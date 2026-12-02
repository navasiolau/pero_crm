"""Проверки разделённой подготовки, активации и W07 без доступа к Docker/БД."""
import contextlib
import copy
import datetime
import json
import os
from pathlib import Path
import stat
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

from test_kp_paired import PairedRuntime, NEW_RENDERER, NEW_ROOT, OLD_RENDERER
from test_watch_crm import NEW_IMAGE, NEXT_IMAGE, OLD_IMAGE, PREVIOUS_REVISION, REVISION, process_is_stopped, watcher


WEB_REF = f"{watcher.WEB_REPOSITORY}@{NEW_IMAGE}"
RENDERER_REF = f"{watcher.KP_REPOSITORY}@{NEW_ROOT}"


class PreparationRuntime(PairedRuntime):
    def __init__(self):
        super().__init__()
        self.missing.update((WEB_REF, RENDERER_REF))
        self.transfers = []
        self.after_transfer = lambda _reference: None
        self.activation = None
        self.before_activation = None
        self.owns_lock = False

    def prepare_image(self, target, reference, operation):
        if not self.owns_lock:
            raise AssertionError("Скачивание должно владеть блокировкой")
        self.start_deadline(watcher.PULL_SECONDS)
        self.now += 350
        self.transfers.append((reference, operation))
        self.after_transfer(reference)
        self.require_refresh_idle(target)
        self.missing.remove(reference)

    @contextlib.contextmanager
    def inherit_lock(self, _target, _descriptor):
        self.owns_lock = True
        try:
            yield
        finally:
            self.owns_lock = False

    def request_activation(self, _target):
        if self.owns_lock:
            raise AssertionError("Штатный entrypoint сам захватывает блокировку")
        self.before_activation = (self.web["Image"], self.renderer["Image"], self.local_image, self.now)
        self.activation = watcher.watch(self, allow_prepare=False)


class ReleasePreparationTests(unittest.TestCase):
    def test_long_transfers_finish_before_fresh_activation_budget(self):
        runtime = PreparationRuntime()
        original_db = copy.deepcopy(runtime.db)
        scheduled = watcher.watch(runtime)
        self.assertEqual(scheduled["status"], "preparation-scheduled")
        self.assertEqual(runtime.pairs, [])
        self.assertEqual(runtime.now, 0)
        self.assertEqual(watcher.run_preparation(runtime, 7), 0)
        self.assertEqual(runtime.transfers, [(WEB_REF, "web-pull"), (RENDERER_REF, "kp-renderer-pull")])
        self.assertEqual(runtime.before_activation, (OLD_IMAGE, OLD_RENDERER, OLD_IMAGE, 700))
        self.assertEqual(runtime.deadline, 700 + 200)
        self.assertEqual(runtime.activation["status"], "deployed")
        self.assertEqual(runtime.pairs, [{"web": WEB_REF, "kp-renderer": RENDERER_REF}])
        self.assertEqual(runtime.db, original_db)
        self.assertEqual(runtime.local_image, NEW_IMAGE)
        self.assertEqual(runtime.renderer["Image"], NEW_RENDERER)
        phases = {value["phase"]: value for value in runtime.deployments}
        self.assertEqual(list(phases), ["queued", "preparing-web", "preparing-renderer", "ready", "activating", "deployed"])
        for phase in ("preparing-web", "preparing-renderer", "ready", "activating"):
            status = phases[phase]
            self.assertEqual((status["currentRevision"], status["targetRevision"]), (PREVIOUS_REVISION, REVISION))
            self.assertEqual(datetime.datetime.fromisoformat(status["nextAttemptAt"]).minute % 5, 0)
        self.assertEqual(phases["ready"]["targetRendererDigest"], NEW_ROOT)
        self.assertEqual(phases["deployed"]["currentRevision"], REVISION)
        self.assertIsNone(phases["deployed"]["nextAttemptAt"])

    def test_interruption_retries_on_next_tick_and_reuses_completed_web(self):
        runtime = PreparationRuntime()

        def disconnect(reference):
            if reference == RENDERER_REF:
                raise watcher.WatchError("kp-renderer-pull-timeout")

        runtime.after_transfer = disconnect
        self.assertEqual(watcher.watch(runtime)["status"], "preparation-scheduled")
        self.assertEqual(watcher.run_preparation(runtime, 7), 1)
        self.assertEqual(runtime.deployments[-1]["phase"], "retry")
        self.assertEqual(runtime.deployments[-1]["reason"], "kp-renderer-pull-timeout")
        self.assertEqual(runtime.local_image, OLD_IMAGE)
        self.assertIsNone(runtime.activation)
        runtime.after_transfer = lambda _reference: None
        self.assertEqual(watcher.watch(runtime)["status"], "preparation-scheduled")
        self.assertEqual(watcher.run_preparation(runtime, 7), 0)
        self.assertEqual([reference for reference, _ in runtime.transfers], [WEB_REF, RENDERER_REF, RENDERER_REF])

    def test_new_registry_revision_or_rebuilt_digest_invalidates_preparation(self):
        for revision in (REVISION, "f" * 40):
            with self.subTest(revision=revision):
                runtime = PreparationRuntime()
                runtime.after_transfer = lambda _ref: setattr(runtime, "remote_release",
                                                                lambda _target: watcher.RegistryRelease(NEXT_IMAGE, revision))
                self.assertEqual(watcher.watch(runtime)["status"], "preparation-scheduled")
                self.assertEqual(watcher.run_preparation(runtime, 7), 1)
                self.assertEqual(runtime.local_image, OLD_IMAGE)
                self.assertIsNone(runtime.activation)
                self.assertEqual(runtime.transfers, [(WEB_REF, "web-pull")])
                self.assertEqual(runtime.deployments[-1]["targetRevision"], revision)
                self.assertEqual(runtime.deployments[-1]["targetWebDigest"], NEXT_IMAGE)
                self.assertEqual(runtime.deployments[-1]["reason"], "registry-release-superseded")

    def test_refresh_stops_preparation_and_next_idle_tick_resumes(self):
        runtime = PreparationRuntime()
        runtime.after_transfer = lambda _reference: setattr(runtime, "refresh", True)
        self.assertEqual(watcher.watch(runtime)["status"], "preparation-scheduled")
        self.assertEqual(watcher.run_preparation(runtime, 7), 1)
        self.assertEqual(runtime.deployments[-1]["reason"], "refresh-active")
        self.assertEqual(runtime.local_image, OLD_IMAGE)
        self.assertFalse(runtime.pairs)
        with self.assertRaisesRegex(watcher.WatchError, "refresh-active"):
            watcher.watch(runtime)
        self.assertEqual(runtime.calls.count("queue"), 1)
        runtime.refresh = False
        runtime.after_transfer = lambda _reference: None
        self.assertEqual(watcher.watch(runtime)["status"], "preparation-scheduled")
        self.assertEqual(watcher.run_preparation(runtime, 7), 0)
        self.assertEqual(runtime.activation["status"], "deployed")

    def test_ready_entrypoint_will_not_launch_another_worker_for_a_cache_miss(self):
        runtime = PreparationRuntime()
        self.assertEqual(watcher.watch(runtime, allow_prepare=False)["status"], "deferred")
        self.assertEqual(runtime.deployments[-1]["reason"], "release-cache-missing")
        self.assertNotIn("queue", runtime.calls)

    def test_unhealthy_pair_uses_prior_revision_in_retry_after_rollback(self):
        runtime = PairedRuntime()
        runtime.fail_new = True
        with self.assertRaises(watcher.WatchError):
            watcher.watch(runtime)
        self.assertEqual([value["phase"] for value in runtime.deployments], ["activating", "retry"])
        self.assertEqual(runtime.deployments[-1]["currentRevision"], PREVIOUS_REVISION)
        self.assertEqual(runtime.deployments[-1]["targetRevision"], REVISION)
        self.assertEqual(runtime.local_image, OLD_IMAGE)


class RuntimePreparationTests(unittest.TestCase):
    def test_pull_uses_immutable_reference_and_separate_bounded_process(self):
        runtime = watcher.DockerRuntime()
        target = watcher.target_for("crm", "/opt/crm")
        with patch.object(runtime, "image_free_bytes", return_value=watcher.MIN_IMAGE_FREE_BYTES), patch.object(
                runtime, "command") as command, patch.object(runtime, "monotonic", return_value=0):
            runtime.start_deadline(200)
            runtime.prepare_image(target, WEB_REF, "web-pull")
        args, operation = command.call_args.args
        self.assertEqual(args, ["timeout", "--signal=KILL", "595s", *watcher.DOCKER, "pull", WEB_REF])
        self.assertEqual(operation, "web-pull")
        self.assertEqual(runtime.deadline, 600)
        self.assertTrue(command.call_args.kwargs["hold_lock"])
        self.assertEqual(command.call_args.kwargs["timeout"], 600)
        with self.assertRaisesRegex(watcher.WatchError, "preparation-image-reference"):
            runtime.prepare_image(target, target.image, "web-pull")

    def test_low_disk_space_between_transfers_refuses_client_start(self):
        runtime = watcher.DockerRuntime()
        target = watcher.target_for("crm", "/opt/crm")
        with patch.object(runtime, "image_free_bytes", return_value=watcher.MIN_IMAGE_FREE_BYTES - 1), patch.object(
                runtime, "command") as command:
            with self.assertRaisesRegex(watcher.WatchError, "insufficient-image-space"):
                runtime.prepare_image(target, RENDERER_REF, "kp-renderer-pull")
        command.assert_not_called()

    def test_remote_metadata_requires_full_digest_and_revision(self):
        runtime = watcher.DockerRuntime()
        target = watcher.target_for("crm", "/opt/crm")
        def metadata(digest, revision, repository="navasiolau/pero_crm"):
            return digest + " " + json.dumps({"config": {"Labels": {
                "org.opencontainers.image.revision": revision, "pero.ci.repository": repository, "pero.ci.service": "web"}}})

        with patch.object(runtime, "command", return_value=metadata(NEW_IMAGE, REVISION)) as command:
            self.assertEqual(runtime.remote_release(target), watcher.RegistryRelease(NEW_IMAGE, REVISION))
        self.assertEqual(command.call_args.args[0][:8],
                         watcher.DOCKER + ["buildx", "imagetools", "inspect", target.image, "--format"])
        for invalid in ("", metadata(NEW_IMAGE, "short"), metadata("sha256:abcd", REVISION),
                        metadata(NEW_IMAGE, REVISION, "foreign/testrun")):
            with patch.object(runtime, "command", return_value=invalid):
                with self.assertRaisesRegex(watcher.WatchError, "registry-release-invalid"):
                    runtime.remote_release(target)

    def test_deployment_snapshot_is_separate_from_last_activation_result(self):
        with tempfile.TemporaryDirectory() as directory:
            base = Path(directory)
            journal = watcher.ResultJournal(base / "state", base / "history.jsonl",
                                            owner_uid=os.getuid() if hasattr(os, "getuid") else 0)
            journal.record({"status": "deployed", "revision": PREVIOUS_REVISION})
            journal.record_deployment({"phase": "preparing-web", "targetRevision": REVISION})
            journal.record_deployment({"phase": "ready", "targetRevision": REVISION})
            result = json.loads((base / "state" / "result.json").read_text())
            deployment = base / "state" / "deployment.json"
            self.assertEqual(result["revision"], PREVIOUS_REVISION)
            self.assertEqual(json.loads(deployment.read_text())["phase"], "ready")
            self.assertEqual(len((base / "history.jsonl").read_text().splitlines()), 1)
            if os.name == "posix":
                self.assertEqual(stat.S_IMODE(deployment.stat().st_mode), 0o600)

    @unittest.skipUnless(sys.platform == "linux", "Процессы и flock проверяются в Linux CI")
    def test_preparation_worker_keeps_lock_after_scheduler_exits(self):
        runtime, worker, contender = (watcher.DockerRuntime() for _ in range(3))
        target = watcher.target_for("crm-staging", "/opt/crm-staging")
        with tempfile.TemporaryDirectory() as directory, contextlib.ExitStack() as locks:
            def check_file(info):
                watcher.require(stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid()
                                and stat.S_IMODE(info.st_mode) == 0o600, "unsafe-lock")

            with patch.object(watcher.DockerRuntime, "lock_path", return_value=Path(directory) / "lock"), patch.object(
                    watcher.DockerRuntime, "check_lock", side_effect=check_file):
                self.assertTrue(locks.enter_context(runtime.lock(target)))
                descriptor = os.dup(runtime._lock_fd)
                with worker.inherit_lock(target, descriptor):
                    locks.close()
                    with contender.lock(target) as acquired:
                        self.assertFalse(acquired)
                with contender.lock(target) as acquired:
                    self.assertTrue(acquired)

    @unittest.skipUnless(sys.platform == "linux", "Остановка process group проверяется в Linux CI")
    def test_w07_marker_cancels_running_cli_group(self):
        runtime = watcher.DockerRuntime()
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            pid_path = root / "child.pid"
            marker = root / "active.json"
            marker_data = json.dumps({"owner": "pero-staging-refresh-v1", "runId": "a" * 8 + "-aaaa-aaaa-aaaa-" + "a" * 12})
            script = ("import os,pathlib,subprocess,sys,time; "
                      "p=subprocess.Popen([sys.executable,'-c','import time; time.sleep(20)']); "
                      f"pathlib.Path({str(pid_path)!r}).write_text(str(p.pid)); "
                      f"os.umask(0o077); pathlib.Path({str(marker)!r}).write_text({marker_data!r}); time.sleep(20)")

            def guard():
                watcher.require(not watcher.refresh_active(root, owner_uid=os.getuid()), "refresh-active")

            started = time.monotonic()
            with self.assertRaisesRegex(watcher.WatchError, "refresh-active"):
                runtime.command([sys.executable, "-c", script], "test-pull", timeout=10, guard=guard)
            self.assertLess(time.monotonic() - started, 7)
            state = Path(f"/proc/{int(pid_path.read_text())}/stat")
            deadline = time.monotonic() + 1
            while not process_is_stopped(state) and time.monotonic() < deadline:
                time.sleep(0.01)
            self.assertTrue(process_is_stopped(state))
            marker.write_text(json.dumps({"owner": "pero-staging-refresh-v1", "runId": None}))
            guard()
