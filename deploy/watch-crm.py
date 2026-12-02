#!/usr/bin/env python3
"""Обновляет web и opt-in renderer известной CRM-среды; staging идёт через W07."""
from __future__ import annotations

from contextlib import contextmanager
from dataclasses import dataclass
import datetime
import json
import ipaddress
import os
from pathlib import Path
import re
import signal
import socket
import stat
import subprocess
import sys
import tempfile
import time
from urllib.parse import parse_qs, unquote, urlsplit
import uuid


IMAGE_RE = re.compile(r"sha256:[0-9a-f]{64}\Z")
CONTAINER_RE = re.compile(r"[0-9a-f]{64}\Z")
REVISION_RE = re.compile(r"[0-9a-f]{40}\Z")
DOCKER = ["docker", "--host", "unix:///var/run/docker.sock"]
KP_REPOSITORY = "ghcr.io/navasiolau/pero_kp_renderer"
WEB_REPOSITORY = "ghcr.io/navasiolau/pero_crm"
WATCH_PIN_VARIABLES = {"CRM_WATCH_WEB_IMAGE", "CRM_WATCH_KP_IMAGE", "CRM_WATCH_SKIP_MIGRATION"}
MIN_IMAGE_FREE_BYTES = 3 * 1024 ** 3
MAX_IMAGE_REMOVALS = 20
SWITCH_SECONDS = 200
PULL_SECONDS = 600
WATCH_INTERVAL_SECONDS = 300
REFRESH_ROOT = Path("/var/lib/pero-staging-refresh")
READY_ONLY_ENV = "PERO_CRM_WATCH_READY_ONLY"


class WatchError(RuntimeError):
    """Только фиксированный код, без stdout/stderr команд или секретов."""

    def __init__(self, code: str):
        super().__init__(code)
        self.code = code
        self.context: dict = {}


def require(condition: bool, code: str) -> None:
    if not condition:
        raise WatchError(code)


def executable_renderer_tmpfs(value: object) -> bool:
    """Разрешён только ограниченный /tmp для извлечённого Chromium, без noexec."""
    flags = value.split(",") if isinstance(value, str) else []
    return len(flags) == 5 and set(flags) == {"rw", "nosuid", "exec", "size=512m", "mode=1777"}


@dataclass(frozen=True)
class Target:
    project: str
    directory: str
    image: str


def target_for(hostname: str, directory: str) -> Target:
    tag = {"crm": "main", "crm-staging": "staging"}.get(hostname)
    require(tag is not None and directory == f"/opt/{hostname}", "target-mismatch")
    return Target(hostname, directory, f"ghcr.io/navasiolau/pero_crm:{tag}")


@dataclass(frozen=True)
class RegistryRelease:
    digest: str
    revision: str

    @property
    def web_ref(self) -> str:
        return f"{WEB_REPOSITORY}@{self.digest}"


@dataclass(frozen=True)
class CachedRelease:
    web: dict | None
    renderer_ref: str | None = None
    renderer: dict | None = None

    @property
    def ready(self) -> bool:
        return self.web is not None and (self.renderer_ref is None or self.renderer is not None)


def check_config(config: dict, target: Target) -> None:
    require(config.get("name") == target.project, "compose-project-mismatch")
    services = config.get("services", {})
    web, db = services.get("web", {}), services.get("db", {})
    require(web.get("image") == target.image, "compose-image-mismatch")
    require("build" not in web, "compose-build-forbidden")
    require(web.get("pull_policy") in (None, "always", "missing", "if_not_present"),
            "compose-pull-policy-mismatch")
    health = web.get("healthcheck", {})
    test = health.get("test", [])
    require(not health.get("disable") and isinstance(test, list) and len(test) > 1
            and test[0] in ("CMD", "CMD-SHELL"), "compose-healthcheck-missing")
    require(bool(db.get("image")) and bool(db.get("volumes")), "compose-database-missing")
    if kp_enabled(config):
        renderer = services.get("kp-renderer", {})
        tag = target.image.rsplit(":", 1)[1]
        require(renderer.get("image") == f"{KP_REPOSITORY}:{tag}" and "build" not in renderer
                and "kp" in renderer.get("profiles", []), "kp-compose-image")
        require(not renderer.get("ports") and renderer.get("read_only") is True
                and not renderer.get("privileged"), "kp-compose-bounds")
        if renderer.get("environment", {}).get("PERO_KP_SPOOL_DIR") == "/spool":
            volumes = renderer.get("volumes", [])
            require(len(volumes) == 1 and volumes[0].get("type") == "volume"
                    and volumes[0].get("source") == "kp_render_spool" and volumes[0].get("target") == "/spool"
                    and not volumes[0].get("read_only")
                    and config.get("volumes", {}).get("kp_render_spool", {}).get("name") == f"{target.project}_kp_render_spool"
                    and not config["volumes"]["kp_render_spool"].get("external")
                    and not config["volumes"]["kp_render_spool"].get("driver_opts")
                    and config["volumes"]["kp_render_spool"].get("driver", "local") == "local"
                    and renderer.get("mem_limit") in (None, 0, "0") and float(renderer.get("cpus") or 0) == 0
                    and renderer.get("pids_limit") in (None, 0, -1) and renderer.get("oom_score_adj") == 1000
                    and set(renderer.get("cap_drop", [])) == {"ALL"}
                    and any(value in ("no-new-privileges", "no-new-privileges:true") for value in renderer.get("security_opt", [])), "kp-compose-bounds")
        else:
            require(not renderer.get("volumes") and renderer.get("pids_limit") == 128
                    and float(renderer.get("cpus", 0)) == 1
                    and str(renderer.get("mem_limit")) in ("1536m", "1610612736"), "kp-compose-bounds")
        mounts = renderer.get("tmpfs", [])
        require(isinstance(mounts, list) and len(mounts) == 1 and isinstance(mounts[0], str)
                and mounts[0].startswith("/tmp:") and executable_renderer_tmpfs(mounts[0][5:]), "kp-compose-tmpfs")
        require(set(renderer.get("networks", {})) == {"kp_render"}
                and "kp_render" in web.get("networks", {})
                and config.get("networks", {}).get("kp_render", {}).get("internal") is True, "kp-compose-network")
        secret = renderer.get("environment", {}).get("PERO_KP_RENDERER_SECRET")
        require(isinstance(secret, str) and len(secret) >= 32
                and secret == web.get("environment", {}).get("PERO_KP_RENDERER_SECRET"), "kp-compose-secret")


def kp_enabled(config: dict) -> bool:
    return str(config.get("services", {}).get("web", {}).get("environment", {}).get("PERO_KP_ENABLED", "0")) == "1"


def container_environment(container: dict) -> dict:
    return dict(value.split("=", 1) for value in container.get("Config", {}).get("Env", []) if "=" in value)


def migration_enabled(config: dict, target: Target) -> bool:
    web = config["services"]["web"]
    env = web.get("environment") or {}
    secret_path = target.directory + "/.pero-migrator.env"
    volumes = [mount for mount in web.get("volumes", []) if mount.get("target") == "/run/pero-crm/migrator.env"]
    if str(env.get("PERO_DB_MIGRATE_ON_START", "0")) != "1":
        if target.project == "crm":
            require(not volumes and str(env.get("PERO_DB_ENFORCE_RUNTIME", "0")) == "0", "migration-mode-refused")
        return False
    require(target == target_for(target.project, target.directory)
            and str(env.get("PERO_DB_ENFORCE_RUNTIME")) == "1", "migration-mode-refused")
    require(not any(env.get(key) for key in ("DATABASE_MIGRATION_URL", "DB_PASSWORD", "POSTGRES_PASSWORD",
                                            "DIRECT_URL", "SHADOW_DATABASE_URL")), "migration-web-credentials")
    require(str(env.get("PERO_DB_SKIP_MIGRATION", "0")) == "0", "migration-bypass-refused")
    if target.project == "crm":
        require(not any(web.get(key) for key in ("entrypoint", "command", "user", "privileged")),
                "migration-web-startup-override")
    require(len(volumes) == 1 and volumes[0].get("type") == "bind" and volumes[0].get("read_only") is True
            and volumes[0].get("source") == secret_path
            and volumes[0].get("bind", {}).get("create_host_path") is False, "migration-mount-refused")
    return True


def migration_cutover_needed(web: dict, config: dict) -> bool:
    actual = container_environment(web)
    expected = config["services"]["web"].get("environment") or {}
    return any(actual.get(key) != expected.get(key) for key in ("DATABASE_URL", "PERO_DB_ENFORCE_RUNTIME"))


def migration_image(runtime, image: dict, current_id: str) -> str:
    def ci_identity(candidate: dict) -> tuple[int, int]:
        labels = candidate.get("Config", {}).get("Labels") or {}
        require(bool(image_identity(candidate)[1]) and labels.get("pero.ci.repository") == "navasiolau/pero_crm"
                and labels.get("pero.ci.service") == "web"
                and all(isinstance(labels.get(key), str) and re.fullmatch(r"[1-9][0-9]*", labels[key])
                        for key in ("pero.ci.run", "pero.ci.attempt")), "migration-image-ci-identity")
        return int(labels["pero.ci.run"]), int(labels["pero.ci.attempt"])

    wanted = image_identity(image)
    issued = ci_identity(image)
    require((image.get("Config", {}).get("Labels") or {}).get("pero.crm.runtime-init") == "1", "migration-image-runtime-init")
    if wanted[0] != current_id:
        previous = runtime.inspect_image_ref(current_id)
        require(image_identity(previous)[0] == current_id and issued > ci_identity(previous), "migration-rollback-refused")
    reference = immutable_ref(image, WEB_REPOSITORY)
    require(image_identity(runtime.inspect_image_ref(reference)) == wanted, "migration-image-drift")
    return reference


def bound_database_url(value: str, expected_database: str) -> str:
    try:
        url = urlsplit(value)
        role = unquote(url.username or "")
        require(url.scheme in ("postgres", "postgresql") and url.hostname == "db" and url.port in (None, 5432)
                and url.path == f"/{expected_database}" and bool(url.password) and not url.fragment
                and parse_qs(url.query, keep_blank_values=True, strict_parsing=True) in ({}, {"schema": ["public"]})
                and bool(re.fullmatch(r"[a-zA-Z_][a-zA-Z0-9_-]{0,62}", role)), "migration-database-url")
    except (TypeError, ValueError, AttributeError):
        raise WatchError("migration-database-url") from None
    return role


def immutable_ref(image: dict, repository: str) -> str:
    refs = {value for value in image.get("RepoDigests", [])
            if re.fullmatch(re.escape(repository) + r"@sha256:[0-9a-f]{64}", value)}
    require(len(refs) == 1, "kp-image-digest")
    return refs.pop()


def kp_binding(web: dict, renderer: dict | None = None) -> dict:
    image, revision = image_identity(web)
    labels = web.get("Config", {}).get("Labels") or {}
    digest = labels.get("pero.kp.renderer-index", "")
    require(bool(REVISION_RE.fullmatch(revision or "")) and bool(IMAGE_RE.fullmatch(digest))
            and labels.get("pero.kp.protocol") == "1" and labels.get("pero.ci.service") == "web", "kp-web-binding")
    for key in ("template", "source", "fonts"):
        require(bool(re.fullmatch(r"[0-9a-f]{64}", labels.get(f"pero.kp.{key}", ""))), "kp-template-binding")
    require(labels.get("pero.kp.chromium") == "141.0.0" and labels.get("pero.kp.puppeteer") == "24.43.1", "kp-runtime-binding")
    result = {"web": immutable_ref(web, WEB_REPOSITORY), "kp-renderer": f"{KP_REPOSITORY}@{digest}",
              "revision": revision, "web_id": image}
    if renderer is not None:
        renderer_id, renderer_revision = image_identity(renderer)
        other = renderer.get("Config", {}).get("Labels") or {}
        require(immutable_ref(renderer, KP_REPOSITORY) == result["kp-renderer"]
                and renderer_revision == revision and other.get("pero.ci.service") == "kp-renderer", "kp-renderer-binding")
        for key in ("protocol", "template", "source", "fonts", "chromium", "puppeteer"):
            require(other.get(f"pero.kp.{key}") == labels.get(f"pero.kp.{key}"), "kp-template-binding")
        for key in ("pero.ci.repository", "pero.ci.run", "pero.ci.attempt"):
            require(bool(labels.get(key)) and labels.get(key) == other.get(key), "kp-release-binding")
        require(labels["pero.ci.repository"] == "navasiolau/pero_crm"
                and bool(re.fullmatch(r"[1-9][0-9]*", labels["pero.ci.run"]))
                and bool(re.fullmatch(r"[1-9][0-9]*", labels["pero.ci.attempt"])), "kp-release-binding")
        result["renderer_id"] = renderer_id
    return result


def check_container(value: dict, target: Target, service: str, *, require_running: bool = True) -> None:
    require(bool(CONTAINER_RE.fullmatch(value.get("Id", ""))), "container-id-invalid")
    require(value.get("Name") == f"/{target.project}-{service}-1", "container-name-mismatch")
    labels = value.get("Config", {}).get("Labels") or {}
    require(labels.get("com.docker.compose.project") == target.project
            and labels.get("com.docker.compose.service") == service
            and labels.get("com.docker.compose.project.working_dir") == target.directory,
            "container-owner-mismatch")
    require(bool(IMAGE_RE.fullmatch(value.get("Image", ""))), "container-image-invalid")
    require(not require_running or value.get("State", {}).get("Running") is True, "container-not-running")


def health_status(container: dict) -> str:
    status = container.get("State", {}).get("Health", {}).get("Status", "missing")
    return status if status in ("healthy", "unhealthy", "starting") else "missing"


def database_snapshot(value: dict, target: Target, config: dict) -> tuple:
    check_container(value, target, "db")
    require(health_status(value) == "healthy", "database-unhealthy")
    mounts = value.get("Mounts", [])
    data = [m for m in mounts if m.get("Destination") == "/var/lib/postgresql/data"]
    declared = [m for m in config["services"]["db"]["volumes"]
                if m.get("target") == "/var/lib/postgresql/data"]
    require(len(data) == len(declared) == 1, "database-data-mount-missing")
    actual, wanted = data[0], declared[0]
    require(actual.get("RW") is True and actual.get("Type") == wanted.get("type")
            and bool(actual.get("Source")), "database-data-mount-mismatch")
    if wanted["type"] == "volume":
        name = config.get("volumes", {}).get(wanted.get("source"), {}).get("name")
        require(bool(name) and actual.get("Name") == name, "database-volume-mismatch")
    elif wanted["type"] == "bind":
        require(actual.get("Source") == wanted.get("source"), "database-bind-mismatch")
    else:
        raise WatchError("database-data-mount-unsupported")
    # Сравниваем все поля всех mounts, не только имя pgdata.
    return value["Id"], tuple(sorted(json.dumps(m, sort_keys=True) for m in mounts))


def image_identity(value: dict) -> tuple[str, str | None]:
    image = value.get("Id", "")
    require(bool(IMAGE_RE.fullmatch(image)), "desired-image-invalid")
    revision = (value.get("Config", {}).get("Labels") or {}).get("org.opencontainers.image.revision")
    require(revision is None or bool(REVISION_RE.fullmatch(revision)), "image-revision-invalid")
    return image, revision


def check_renderer_container(value: dict, target: Target, config: dict, *, allow_stopped=False) -> None:
    check_container(value, target, "kp-renderer", require_running=not allow_stopped)
    host = value.get("HostConfig", {})
    network = config["networks"]["kp_render"].get("name", f"{target.project}_kp_render")
    tmpfs = host.get("Tmpfs", {})
    require(isinstance(tmpfs, dict) and set(tmpfs) == {"/tmp"}
            and executable_renderer_tmpfs(tmpfs["/tmp"]), "kp-container-tmpfs")
    mounts = value.get("Mounts", [])
    disk = [mount for mount in mounts if mount.get("Type") != "tmpfs"]
    environment = dict(entry.split("=", 1) for entry in value.get("Config", {}).get("Env", []) if "=" in entry)
    legacy = (not environment.get("PERO_KP_SPOOL_DIR") and host.get("Memory") == 1536 * 1024 * 1024 and host.get("NanoCpus") == 1_000_000_000
              and host.get("PidsLimit") == 128 and not host.get("Binds") and not disk)
    spooled = (environment.get("PERO_KP_SPOOL_DIR") == "/spool" and host.get("Memory") == 0
               and host.get("NanoCpus") == 0 and host.get("PidsLimit") in (None, 0, -1)
               and host.get("OomScoreAdj") == 1000 and len(disk) == 1
               and disk[0].get("Type") == "volume" and disk[0].get("Driver") == "local"
               and disk[0].get("Name") == f"{target.project}_kp_render_spool"
               and disk[0].get("Destination") == "/spool" and disk[0].get("RW") is True
               and set(host.get("CapDrop", [])) == {"ALL"}
               and any(value in ("no-new-privileges", "no-new-privileges:true") for value in host.get("SecurityOpt", [])))
    require(host.get("ReadonlyRootfs") is True and (legacy or spooled)
            and not host.get("PortBindings")
            and bool(host.get("Tmpfs", {}).get("/tmp")) and not host.get("Privileged")
            and value.get("Config", {}).get("User") == "node", "kp-container-bounds")
    require(set(value.get("NetworkSettings", {}).get("Networks", {})) == {network}
            and host.get("NetworkMode") == network, "kp-container-network")


def read_image_history(lines, project: str) -> dict:
    """Компактный индекс успешных версий; исходный журнал не изменяется."""
    recent: dict = {}
    owned: set[str] = set()
    for line in lines:
        if not line.strip():
            continue
        require(len(line) <= 65536, "image-history-line-too-large")
        try:
            row = json.loads(line)
        except (ValueError, TypeError):
            raise WatchError("invalid-image-history") from None
        require(isinstance(row, dict), "invalid-image-history")
        if row.get("project") != project or row.get("status") not in ("deployed", "unchanged") or row.get("health") != "healthy":
            continue
        images = [row.get("image"), row.get("renderer")]
        owned.update(value for value in images if isinstance(value, str) and IMAGE_RE.fullmatch(value))
        revision = row.get("revision")
        if (not isinstance(revision, str) or not REVISION_RE.fullmatch(revision)
                or not isinstance(row.get("image"), str) or not IMAGE_RE.fullmatch(row["image"])
                or (row.get("renderer") is not None and (not isinstance(row["renderer"], str) or not IMAGE_RE.fullmatch(row["renderer"])))):
            # Не выдаём неполный участок истории за две проверенные версии.
            # Более поздние успешные версии заново заполнят окно хранения.
            recent.clear()
            continue
        release = {"revision": revision, "images": [value for value in images if isinstance(value, str) and IMAGE_RE.fullmatch(value)]}
        recent.pop(revision, None)
        recent[revision] = release
        if len(recent) > 3:
            del recent[next(iter(recent))]
    return {"releases": list(recent.values())[::-1], "owned": owned}


def image_cache_fingerprint(image: dict) -> dict:
    labels = image.get("Config", {}).get("Labels") or {}
    return {"id": image.get("Id"), "created": image.get("Created"),
            "tags": sorted(image.get("RepoTags") or []), "digests": sorted(image.get("RepoDigests") or []),
            "revision": labels.get("org.opencontainers.image.revision"),
            "repository": labels.get("pero.ci.repository"), "service": labels.get("pero.ci.service")}


def image_created(value):
    try:
        parsed = datetime.datetime.fromisoformat(value.replace("Z", "+00:00"))
        return parsed.timestamp() if parsed.tzinfo is not None else None
    except (AttributeError, TypeError, ValueError, OverflowError):
        return None


def managed_digest_reference(value) -> bool:
    return isinstance(value, str) and any(re.fullmatch(re.escape(repo) + r"@sha256:[a-f0-9]{64}", value)
                                         for repo in (WEB_REPOSITORY, KP_REPOSITORY))


def image_digest_references(image: dict) -> set[str]:
    # Containerd может показывать immutable repo@digest и в RepoTags.
    # Это ссылка обычного парного deploy, а не пользовательский именованный pin.
    return set(image.get("RepoDigests") or []) | {value for value in (image.get("RepoTags") or []) if managed_digest_reference(value)}


def named_image_tags(image: dict) -> list[str]:
    return [value for value in (image.get("RepoTags") or []) if not managed_digest_reference(value)]


def image_retention_plan(snapshot: dict, current_images: dict) -> dict:
    images = {image["Id"]: image for image in snapshot["images"] if IMAGE_RE.fullmatch(image.get("Id") or "")}
    current = {value for value in current_images.values() if value is not None}
    require(current and current <= images.keys(), "current-cache-images-missing")
    current_web = images[current_images["web"]]
    revision = (current_web.get("Config", {}).get("Labels") or {}).get("org.opencontainers.image.revision")
    require(isinstance(revision, str) and REVISION_RE.fullmatch(revision), "current-cache-revision-missing")
    cutoff = image_created(current_web.get("Created"))
    require(cutoff is not None, "current-cache-created-missing")
    protected = set(snapshot["used"]) | current | {key for key, value in images.items() if named_image_tags(value)}
    protected.update(image["Parent"] for image in images.values() if isinstance(image.get("Parent"), str) and IMAGE_RE.fullmatch(image["Parent"]))
    previous = [row for row in snapshot["history"]["releases"] if row["revision"] != revision][:2]
    for row in previous:
        protected.update(row["images"])
    # Защищённый web может ссылаться на ещё не запущенный renderer кандидата.
    for key, image in images.items():
        if key in protected:
            digest = (image.get("Config", {}).get("Labels") or {}).get("pero.kp.renderer-index")
            if isinstance(digest, str) and IMAGE_RE.fullmatch(digest):
                protected.update(other_id for other_id, other in images.items()
                                 if KP_REPOSITORY + "@" + digest in image_digest_references(other))
    plan = {"protected": sorted(protected), "versions": [revision] + [row["revision"] for row in previous], "candidates": [], "reason": None}
    if len(previous) < 2:
        plan["reason"] = "history-not-ready"
        return plan
    for key, image in images.items():
        fingerprint = image_cache_fingerprint(image)
        if key in protected or named_image_tags(image):
            continue
        refs = image_digest_references(image)
        if any(not managed_digest_reference(ref) for ref in refs):
            continue
        labelled = (fingerprint["repository"] == "navasiolau/pero_crm" and fingerprint["service"] in ("web", "kp-renderer")
                    and isinstance(fingerprint["revision"], str) and REVISION_RE.fullmatch(fingerprint["revision"]))
        owned = key in snapshot["history"]["owned"] or labelled or bool(refs)
        created = image_created(fingerprint["created"])
        if owned and created is not None and created < cutoff:
            plan["candidates"].append(fingerprint)
    plan["candidates"].sort(key=lambda item: (item["created"], item["id"]))
    return plan


class ImageRetention:
    """Только image API. SQL, контейнеры, volumes, CI и команда web не меняются."""

    def __init__(self, runtime, target, context, current_images):
        self.runtime, self.target, self.current_images = runtime, target, current_images
        self.report = {"minimumFreeBytes": MIN_IMAGE_FREE_BYTES}
        context["image_cleanup"] = self.report

    def cleanup(self, phase: str, *, until_space: bool) -> dict:
        entry = {"freeBefore": self.runtime.image_free_bytes(), "removed": [], "skipped": [], "status": "complete"}
        self.report[phase] = entry
        if self.runtime.image_retention_budget() <= 15:
            entry.update(status="partial", reason="deadline", freeAfter=entry["freeBefore"])
            return entry
        plan = image_retention_plan(self.runtime.image_cache_snapshot(self.target), self.current_images)
        entry.update(protectedVersions=plan["versions"], protectedCount=len(plan["protected"]), candidateCount=len(plan["candidates"]))
        if plan["reason"]:
            entry.update(status="blocked", reason=plan["reason"])
        for index, candidate in enumerate(plan["candidates"]):
            if until_space and self.runtime.image_free_bytes() >= MIN_IMAGE_FREE_BYTES:
                break
            if index >= MAX_IMAGE_REMOVALS or self.runtime.image_retention_budget() <= 15:
                entry.update(status="partial", reason="bounded-pass")
                break
            if self.runtime.remove_cache_image(self.target, candidate):
                entry["removed"].append(candidate["id"])
            else:
                entry["skipped"].append(candidate["id"])
        entry["freeAfter"] = self.runtime.image_free_bytes()
        # ZFS/containerd могут освобождать блоки после ответа image rm.
        for _ in range(3):
            if not until_space or not entry["removed"] or entry["freeAfter"] >= MIN_IMAGE_FREE_BYTES or self.runtime.image_retention_budget() <= 15:
                break
            self.runtime.sleep(1)
            entry["freeAfter"] = self.runtime.image_free_bytes()
        return entry

    def preflight(self):
        free = self.runtime.image_free_bytes()
        if free >= MIN_IMAGE_FREE_BYTES:
            self.report["preflight"] = {"status": "ready", "freeBefore": free, "freeAfter": free, "removed": []}
            return
        entry = self.cleanup("preflight", until_space=True)
        require(entry["freeAfter"] >= MIN_IMAGE_FREE_BYTES, "insufficient-image-space")

    def finish(self, result):
        self.current_images = {"web": result["image"], "kp-renderer": result.get("renderer")}
        try:
            self.cleanup("after", until_space=False)
        except Exception as error:
            entry = self.report.setdefault("after", {})
            entry.update(status="error", error=error.code if isinstance(error, WatchError) else "image-cleanup-failed")
        return {**result, "image_cleanup": self.report}


def retention_for(runtime, target, context, current_images):
    # Старые fake adapters проверяют прежний контур; production adapter всегда
    # включает ретеншн, его полный путь отдельно покрыт cache-adapter тестами.
    return ImageRetention(runtime, target, context, current_images) if getattr(runtime, "supports_image_retention", False) else None


def observe_release(runtime, target: Target, context: dict) -> RegistryRelease:
    release = runtime.remote_release(target)
    if (context.get("target_web_digest"), context.get("target_revision")) != (release.digest, release.revision):
        context.update(target_web_digest=release.digest, target_revision=release.revision, target_renderer_digest=None)
    return release


def require_current_release(runtime, target: Target, context: dict, release: RegistryRelease) -> None:
    require(observe_release(runtime, target, context) == release, "registry-release-superseded")


def cached_release(runtime, release: RegistryRelease, paired: bool, context: dict) -> CachedRelease:
    web = runtime.cached_image(release.web_ref)
    if web is None:
        return CachedRelease(None)
    require(immutable_ref(web, WEB_REPOSITORY) == release.web_ref
            and image_identity(web)[1] == release.revision, "web-release-binding")
    if not paired:
        return CachedRelease(web)
    reference = kp_binding(web)["kp-renderer"]
    context["target_renderer_digest"] = reference.rsplit("@", 1)[1]
    renderer = runtime.cached_image(reference)
    if renderer is not None:
        kp_binding(web, renderer)
    return CachedRelease(web, reference, renderer)


def record_deployment(runtime, context: dict, phase: str, reason: str | None = None) -> None:
    now = datetime.datetime.now(datetime.timezone.utc)
    next_tick = (int(now.timestamp()) // WATCH_INTERVAL_SECONDS + 1) * WATCH_INTERVAL_SECONDS
    runtime.record_deployment({
        "at": now.isoformat(),
        "project": context["project"],
        "phase": phase,
        "currentRevision": context.get("current_revision"),
        "targetRevision": context.get("target_revision"),
        "targetWebDigest": context.get("target_web_digest"),
        "targetRendererDigest": context.get("target_renderer_digest"),
        "reason": reason,
        "nextAttemptAt": (datetime.datetime.fromtimestamp(next_tick, datetime.timezone.utc).isoformat()
                          if phase != "deployed" else None),
    })


def report_retry(runtime, context: dict, reason: str) -> None:
    if context.get("switch_started") and context.get("rollback") != "healthy":
        context["current_revision"] = None
    record_deployment(runtime, context, "retry", reason)


def snapshot_target(runtime, target: Target, context: dict) -> tuple:
    config = runtime.compose_config(target)
    check_config(config, target)
    migrate = migration_enabled(config, target)
    db_before = database_snapshot(runtime.inspect_container(target, "db"), target, config)
    web = runtime.inspect_container(target, "web")
    check_container(web, target, "web")
    current_image = runtime.inspect_image_ref(web["Image"])
    current_id, revision = image_identity(current_image)
    require(current_id == web["Image"], "web-image-mismatch")
    context.update(image=current_id, web=web["Id"], health=health_status(web), database=db_before[0],
                   current_revision=revision)
    renderer = None
    if kp_enabled(config):
        require(health_status(web) == "healthy", "kp-current-web-unhealthy")
        renderer = runtime.inspect_optional_container(target, "kp-renderer")
        if renderer is not None:
            check_renderer_container(renderer, target, config)
            require(health_status(renderer) == "healthy", "kp-current-renderer-unhealthy")
            kp_binding(current_image, runtime.inspect_image_ref(renderer["Image"]))
    return config, migrate, db_before, web, renderer


def prepare_images(runtime, target: Target) -> bool:
    context = {"project": target.project}
    try:
        runtime.start_deadline(60)
        runtime.require_refresh_idle(target)
        config, _, db_before, _, _ = snapshot_target(runtime, target, context)
        release = observe_release(runtime, target, context)
        paired = kp_enabled(config)
        cached = cached_release(runtime, release, paired, context)
        if cached.web is None:
            record_deployment(runtime, context, "preparing-web")
            runtime.prepare_image(target, release.web_ref, "web-pull")
            runtime.start_deadline(60)
            require_current_release(runtime, target, context, release)
            cached = cached_release(runtime, release, paired, context)
            require(cached.web is not None, "web-cache-missing")
        if cached.renderer_ref is not None and cached.renderer is None:
            record_deployment(runtime, context, "preparing-renderer")
            runtime.prepare_image(target, cached.renderer_ref, "kp-renderer-pull")
            runtime.start_deadline(60)
            cached = cached_release(runtime, release, paired, context)
        runtime.require_refresh_idle(target)
        require(cached.ready, "release-cache-missing")
        require(runtime.compose_config(target) == config, "compose-drift")
        require(database_snapshot(runtime.inspect_container(target, "db"), target, config) == db_before, "database-drift")
        require_current_release(runtime, target, context, release)
        runtime.require_refresh_idle(target)
        record_deployment(runtime, context, "ready")
        return True
    except Exception as error:
        report_retry(runtime, context, error.code if isinstance(error, WatchError) else "preparation-failed")
        return False


def verify_switch(runtime, target: Target, context: dict, release: RegistryRelease, desired: CachedRelease,
                  previous_web: str) -> None:
    actual = cached_release(runtime, release, desired.renderer_ref is not None, context)
    require(actual.ready and image_identity(actual.web) == image_identity(desired.web)
            and (desired.renderer is None or image_identity(actual.renderer) == image_identity(desired.renderer)),
            "release-cache-drift")
    require(image_identity(runtime.inspect_image(target))[0] in (previous_web, desired.web["Id"]), "image-tag-drift")
    require_current_release(runtime, target, context, release)


def watch_pair(runtime, target: Target, config: dict, db_before: tuple, web: dict, renderer: dict | None,
               migrate: bool, release: RegistryRelease, cached: CachedRelease, context: dict,
               retention, health_timeout: float, poll_interval: float) -> dict:
    """Один lock, immutable images и image-only rollback; БД только перечитывается."""
    old_ids = {"web": web["Image"], "kp-renderer": renderer["Image"] if renderer else None}
    before_containers = {"web": (web["Id"], web["Image"]),
                         "kp-renderer": (renderer["Id"], renderer["Image"]) if renderer else None}

    def database_check():
        require(database_snapshot(runtime.inspect_container(target, "db"), target, config) == db_before, "database-drift")

    def containers_check():
        for service, previous in before_containers.items():
            current = runtime.inspect_optional_container(target, service)
            require(((current["Id"], current["Image"]) if current else None) == previous, "kp-container-drift")

    def wait_healthy(ids: dict, timeout: float):
        deadline = runtime.monotonic() + timeout
        while True:
            healthy = True
            containers = {}
            for service, image in ids.items():
                if image is None:
                    continue
                remaining = deadline - runtime.monotonic()
                require(remaining > 0, "kp-pair-health-timeout")
                current = runtime.inspect_container(target, service, timeout=min(15, remaining))
                containers[service] = current
                if service == "kp-renderer":
                    check_renderer_container(current, target, config)
                else:
                    check_container(current, target, service)
                require(current["Image"] == image, "kp-pair-image-mismatch")
                require(health_status(current) != "unhealthy", "kp-pair-unhealthy")
                healthy = healthy and health_status(current) == "healthy"
            if healthy:
                return containers
            runtime.sleep(min(poll_interval, max(0, deadline - runtime.monotonic())))

    changed = False
    try:
        binding = kp_binding(cached.web, cached.renderer)
        desired_ids = {"web": binding["web_id"], "kp-renderer": binding["renderer_id"]}
        context.update(image=binding["web_id"], revision=binding["revision"], renderer=binding["renderer_id"],
                       web_ref=binding["web"], renderer_ref=binding["kp-renderer"])
        require(runtime.compose_config(target) == config, "compose-drift")
        database_check()
        containers_check()
        result = {"project": target.project, "image": binding["web_id"], "renderer": binding["renderer_id"],
                  "revision": binding["revision"], "web_ref": binding["web"], "renderer_ref": binding["kp-renderer"], "database": db_before[0]}
        if old_ids == desired_ids and not (migrate and migration_cutover_needed(web, config)):
            wait_healthy(desired_ids, health_timeout)
            database_check()
            runtime.align_web_tag(target, binding["web"], binding["web_id"])
            unchanged = {**result, "status": "unchanged", "web": web["Id"], "health": "healthy"}
            return retention.finish(unchanged) if retention else unchanged
        verify_switch(runtime, target, context, release, cached, old_ids["web"])
        require(runtime.compose_config(target) == config, "compose-drift")
        if migrate:
            require(migration_image(runtime, cached.web, old_ids["web"]) == binding["web"], "migration-image-drift")
            runtime.migrate_web(target, config, db_before, binding["web"], binding["web_id"])
            context["migration"] = result["migration"] = "applied"
            verify_switch(runtime, target, context, release, cached, old_ids["web"])
            require(runtime.compose_config(target) == config, "compose-drift")
        database_check()
        if not migrate or target.project == "crm":
            containers_check()
        changed = True
        context["switch_started"] = True
        references = {"web": binding["web"], "kp-renderer": binding["kp-renderer"]}
        if migrate:
            runtime.up_stable_pin(target, references, config)
        else:
            runtime.up_pair(target, references)
        deployed = wait_healthy(desired_ids, health_timeout)
        require(runtime.compose_config(target) == config, "compose-drift")
        database_check()
        runtime.align_web_tag(target, binding["web"], binding["web_id"], old_ids["web"])
        completed = {**result, "status": "deployed", "health": "healthy", "web": deployed["web"]["Id"]}
        return retention.finish(completed) if retention else completed
    except Exception:
        if changed:
            runtime.enter_pair_rollback()
            database_check()
            require(runtime.compose_config(target) == config, "kp-rollback-compose-drift")
            # Не перезаписываем чужой образ/контейнер при внешнем вмешательстве.
            for service, image in desired_ids.items():
                current = runtime.inspect_optional_container(target, service)
                if current is not None:
                    check_container(current, target, service, require_running=False)
                    require(current["Image"] in (old_ids[service], image), "kp-rollback-image-drift")
            if migrate and target.project == "crm":
                context["rollback"] = "review-required"
                raise WatchError("migration-rollback-requires-reviewed-recovery") from None
            try:
                if migrate:
                    labels = runtime.inspect_image_ref(old_ids["web"]).get("Config", {}).get("Labels") or {}
                    require(labels.get("pero.crm.runtime-init") == "1" and not migration_cutover_needed(web, config),
                            "migration-rollback-requires-original-config")
                    runtime.up_stable_pin(target, old_ids, config, skip_migration=True)
                else:
                    runtime.up_pair(target, old_ids)
                if old_ids["kp-renderer"] is None:
                    runtime.remove_created_renderer(target, desired_ids["kp-renderer"], config)
                restored = wait_healthy(old_ids, min(30, health_timeout))
                runtime.align_web_tag(target, old_ids["web"], old_ids["web"], desired_ids["web"])
                context["rollback"] = "healthy"
                context.update(image=old_ids["web"], renderer=old_ids["kp-renderer"], web=restored["web"]["Id"])
            except Exception:
                context["rollback"] = "failed"
                raise WatchError("kp-pair-rollback-failed") from None
        raise
    finally:
        runtime.enter_postcheck()
        database_check()


def watch(runtime, *, health_timeout: float = 180, poll_interval: float = 3, allow_prepare: bool = True) -> dict:
    """Core: adapter нужен для локальных тестов без Docker/серверов."""
    context: dict = {}
    runtime.start_deadline(SWITCH_SECONDS)
    try:
        return _watch(runtime, context, health_timeout, poll_interval, allow_prepare)
    except WatchError as error:
        error.context = context
        raise
    except Exception:
        error = WatchError("unexpected-error")
        error.context = context
        raise error from None


def _watch(runtime, context: dict, health_timeout: float, poll_interval: float, allow_prepare: bool) -> dict:
    target = target_for(runtime.hostname(), runtime.cwd())
    context["project"] = target.project
    with runtime.lock(target) as acquired:
        if not acquired:
            return {"status": "busy", "project": target.project}
        try:
            return _watch_locked(runtime, target, context, health_timeout, poll_interval, allow_prepare)
        except Exception as error:
            report_retry(runtime, context, error.code if isinstance(error, WatchError) else "unexpected-error")
            raise


def _watch_locked(runtime, target: Target, context: dict, health_timeout: float, poll_interval: float,
                  allow_prepare: bool) -> dict:
    runtime.require_refresh_idle(target)
    config, migrate, db_before, web, renderer = snapshot_target(runtime, target, context)
    release = observe_release(runtime, target, context)
    paired = kp_enabled(config)
    cached = cached_release(runtime, release, paired, context)
    images = {"web": web["Image"], "kp-renderer": renderer["Image"] if renderer else None,
              "candidate-web": cached.web["Id"] if cached.web else None,
              "candidate-renderer": cached.renderer["Id"] if cached.renderer else None}
    retention = retention_for(runtime, target, context, images)
    try:
        if retention:
            retention.preflight()
    except Exception:
        runtime.enter_postcheck()
        require(database_snapshot(runtime.inspect_container(target, "db"), target, config) == db_before, "database-drift")
        raise
    if not cached.ready:
        if allow_prepare:
            record_deployment(runtime, context, "queued")
            runtime.start_preparation(target)
        else:
            report_retry(runtime, context, "release-cache-missing")
        return {**context, "status": "preparation-scheduled" if allow_prepare else "deferred"}

    record_deployment(runtime, context, "activating")
    if paired:
        runtime.reserve_pair_rollback()
        result = watch_pair(runtime, target, config, db_before, web, renderer, migrate, release, cached,
                            context, retention, health_timeout, poll_interval)
    else:
        result = watch_web(runtime, target, config, db_before, web, migrate, release, cached,
                           context, retention, health_timeout, poll_interval)
    context["current_revision"] = result["revision"]
    record_deployment(runtime, context, "deployed")
    return result


def watch_web(runtime, target: Target, config: dict, db_before: tuple, web: dict, migrate: bool,
              release: RegistryRelease, cached: CachedRelease, context: dict, retention,
              health_timeout: float, poll_interval: float) -> dict:
    desired, revision = image_identity(cached.web)
    context.update(image=desired, revision=revision, web_ref=release.web_ref)
    old_id = web["Image"]

    def check_database():
        current = database_snapshot(runtime.inspect_container(target, "db"), target, config)
        require(current == db_before, "database-drift")

    def check_inputs():
        require(runtime.compose_config(target) == config, "compose-drift")
        check_database()
        current = runtime.inspect_container(target, "web")
        check_container(current, target, "web")
        require((current["Id"], current["Image"]) == (web["Id"], old_id), "web-container-drift")
        return current

    result = {"project": target.project, "image": desired, "revision": revision,
              "web_ref": release.web_ref, "database": db_before[0]}
    try:
        current = check_inputs()
        if old_id == desired and not (migrate and migration_cutover_needed(current, config)):
            require(health_status(current) == "healthy", "web-unhealthy")
            runtime.align_web_tag(target, release.web_ref, desired)
            result.update(status="unchanged", web=web["Id"], health="healthy")
        else:
            verify_switch(runtime, target, context, release, cached, old_id)
            if migrate:
                require(migration_image(runtime, cached.web, old_id) == release.web_ref, "migration-image-drift")
                runtime.migrate_web(target, config, db_before, release.web_ref, desired)
                context["migration"] = result["migration"] = "applied"
                verify_switch(runtime, target, context, release, cached, old_id)
            if not migrate or target.project == "crm":
                check_inputs()
            else:
                check_database()
                require(runtime.compose_config(target) == config, "compose-drift")
            context["switch_started"] = True
            if migrate:
                runtime.up_stable_pin(target, {"web": release.web_ref}, config)
            else:
                runtime.up(target, release.web_ref)
            deadline = runtime.monotonic() + health_timeout
            while True:
                remaining = deadline - runtime.monotonic()
                require(remaining > 0, "web-health-timeout")
                current = runtime.inspect_container(target, "web", timeout=min(30, remaining))
                check_container(current, target, "web")
                context.update(web=current["Id"], health=health_status(current))
                require(current["Image"] == desired, "web-image-mismatch")
                if health_status(current) == "healthy":
                    break
                runtime.sleep(min(poll_interval, max(0, deadline - runtime.monotonic())))
            check_database()
            runtime.align_web_tag(target, release.web_ref, desired, old_id)
            result.update(status="deployed", web=current["Id"], health="healthy")
        return retention.finish(result) if retention else result
    finally:
        runtime.enter_postcheck()
        check_database()


def refresh_active(root: Path = REFRESH_ROOT, *, owner_uid: int = 0) -> bool:
    """Читает тот же marker, который W07 публикует атомарно до переноса данных."""
    try:
        info = root.lstat()
        require(stat.S_ISDIR(info.st_mode) and info.st_uid == owner_uid
                and (os.name != "posix" or stat.S_IMODE(info.st_mode) == 0o700), "unsafe-refresh-state")
        try:
            fd = os.open(root / "active.json", os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0))
        except FileNotFoundError:
            return False
        with os.fdopen(fd, "rb") as stream:
            info = os.fstat(stream.fileno())
            require(stat.S_ISREG(info.st_mode) and info.st_uid == owner_uid and info.st_nlink == 1
                    and (os.name != "posix" or not info.st_mode & 0o077), "unsafe-refresh-state")
            data = stream.read(4097)
        require(len(data) <= 4096, "unsafe-refresh-state")
        marker = json.loads(data)
        require(isinstance(marker, dict) and marker.get("owner") == "pero-staging-refresh-v1"
                and "runId" in marker, "unsafe-refresh-state")
        run = marker["runId"]
        require(run is None or (isinstance(run, str) and str(uuid.UUID(run)) == run), "unsafe-refresh-state")
        return run is not None
    except (OSError, ValueError):
        raise WatchError("unsafe-refresh-state") from None


class DockerRuntime:
    supports_image_retention = True

    def __init__(self):
        self.deadline: float | None = None
        self.postcheck_reserve = 15
        self.kp_mode = False
        self._image_space_paths: list[Path] | None = None
        self._lock_fd: int | None = None

    def image_retention_budget(self) -> float:
        return float("inf") if self.deadline is None else self.deadline - self.monotonic() - self.postcheck_reserve - 5

    def image_free_bytes(self) -> int:
        if self._image_space_paths is None:
            directory = Path(self.command(DOCKER + ["info", "--format", "{{.DockerRootDir}}"], "image-data-root", timeout=10).strip())
            require(directory.is_absolute() and directory.is_dir(), "invalid-image-data-root")
            paths = [Path("/"), directory]
            # В Docker с containerd image store metadata лежит отдельно от root.
            if Path("/var/lib/containerd").is_dir():
                paths.append(Path("/var/lib/containerd"))
            self._image_space_paths = paths
        return min(os.statvfs(path).f_bavail * os.statvfs(path).f_frsize for path in self._image_space_paths)

    def all_container_image_ids(self) -> set[str]:
        ids = self.command(DOCKER + ["container", "ls", "--all", "--quiet", "--no-trunc"], "cache-container-list", timeout=15).split()
        require(all(CONTAINER_RE.fullmatch(value) for value in ids), "invalid-cache-container-id")
        if not ids:
            return set()
        values = json.loads(self.command(DOCKER + ["inspect", "--type", "container", *ids], "cache-container-inspect", timeout=15))
        require(len(values) == len(ids) and all(IMAGE_RE.fullmatch(row.get("Image") or "") for row in values), "invalid-cache-container-images")
        return {row["Image"] for row in values}

    def image_cache_snapshot(self, target: Target) -> dict:
        ids = list(dict.fromkeys(self.command(DOCKER + ["image", "ls", "--all", "--quiet", "--no-trunc"], "image-cache-list", timeout=15).split()))
        require(len(ids) <= 10000 and all(IMAGE_RE.fullmatch(value) for value in ids), "invalid-cache-image-list")
        images = json.loads(self.command(DOCKER + ["image", "inspect", *ids], "image-cache-inspect", timeout=20)) if ids else []
        journal = ResultJournal()
        try:
            fd = os.open(journal.log, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
        except FileNotFoundError:
            history = {"releases": [], "owned": set()}
        else:
            with os.fdopen(fd, "r", encoding="utf8") as stream:
                journal.check_file(os.fstat(stream.fileno()))
                def lines():
                    while True:
                        require(self.image_retention_budget() > 10, "image-history-deadline")
                        line = stream.readline(65537)
                        if not line:
                            break
                        yield line
                history = read_image_history(lines(), target.project)
        return {"images": images, "used": self.all_container_image_ids(), "history": history}

    def remove_cache_image(self, target: Target, candidate: dict) -> bool:
        image_id = candidate["id"]
        require(bool(IMAGE_RE.fullmatch(image_id)), "invalid-image-cleanup-id")
        if image_id in self.all_container_image_ids():
            return False
        actual = image_cache_fingerprint(self.inspect_image_ref(image_id))
        if actual != candidate or any(not managed_digest_reference(tag) for tag in actual["tags"]) or image_id in self.all_container_image_ids():
            return False
        self.command(DOCKER + ["image", "rm", "--no-prune", image_id], "image-remove", timeout=10)
        return True

    def start_deadline(self, seconds: float) -> None:
        self.deadline = self.monotonic() + seconds
        self.postcheck_reserve = 15

    def enter_postcheck(self) -> None:
        self.postcheck_reserve = 0

    def reserve_pair_rollback(self) -> None:
        self.postcheck_reserve = 60  # 45 секунд image rollback + прежний postcheck.

    def enter_pair_rollback(self) -> None:
        self.postcheck_reserve = 15

    def hostname(self) -> str:
        return socket.gethostname()

    def cwd(self) -> str:
        return str(Path.cwd().resolve())

    @staticmethod
    def lock_path(target: Target) -> Path:
        return Path(f"/run/lock/pero-{target.project}-deploy.lock")

    @staticmethod
    def check_lock(info) -> None:
        require(stat.S_ISREG(info.st_mode) and info.st_uid == 0
                and info.st_nlink == 1 and stat.S_IMODE(info.st_mode) == 0o600, "unsafe-lock")

    @contextmanager
    def lock(self, target: Target):
        import fcntl  # Linux runtime; fake tests также работают на Windows.

        descriptor = os.open(self.lock_path(target), os.O_WRONLY | os.O_CREAT | os.O_NOFOLLOW, 0o600)
        try:
            self.check_lock(os.fstat(descriptor))
            try:
                fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                yield False
            else:
                self._lock_fd = descriptor
                yield True
        finally:
            self._lock_fd = None
            os.close(descriptor)

    @contextmanager
    def inherit_lock(self, target: Target, descriptor: int):
        import fcntl

        require(descriptor >= 3, "unsafe-lock")
        opened = os.fstat(descriptor)
        expected = self.lock_path(target).lstat()
        self.check_lock(opened)
        self.check_lock(expected)
        require((opened.st_dev, opened.st_ino) == (expected.st_dev, expected.st_ino), "unsafe-lock")
        fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        self._lock_fd = descriptor
        try:
            yield
        finally:
            self._lock_fd = None
            os.close(descriptor)

    def start_preparation(self, target: Target) -> None:
        helper = Path(target.directory) / "watch-crm.py"
        require(self._lock_fd is not None and Path(__file__).resolve() == helper, "preparation-launch-guard")
        try:
            subprocess.Popen([sys.executable, str(helper), "--prepare-images", str(self._lock_fd)],
                             cwd=target.directory, stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                             stderr=subprocess.DEVNULL, start_new_session=True, pass_fds=(self._lock_fd,))
        except OSError:
            raise WatchError("preparation-launch-failed") from None

    def require_refresh_idle(self, target: Target) -> None:
        if target.project == "crm-staging":
            require(not refresh_active(), "refresh-active")

    def request_activation(self, target: Target) -> None:
        entrypoint = "watch-staging.sh" if target.project == "crm-staging" else "watch-prod.sh"
        path = Path(target.directory) / entrypoint
        info = path.lstat()
        require(stat.S_ISREG(info.st_mode) and info.st_uid == 0
                and info.st_nlink == 1 and not info.st_mode & 0o022, "activation-entrypoint-guard")
        self.start_deadline(255)
        self.enter_postcheck()
        self.command([str(path)], "request-activation", timeout=245, directory=target.directory, ready_only=True)

    def command(self, args: list[str], operation: str, *, timeout: float = 30,
                directory: str | None = None, overrides: dict | None = None, guard=None,
                hold_lock: bool = False, ready_only: bool = False) -> str:
        if self.deadline is not None:
            # До 5 секунд на SIGKILL/reap входят в общий лимит. Последние 15
            # секунд принадлежат postcheck, а не pull/up/health.
            remaining = self.deadline - self.postcheck_reserve - self.monotonic() - 5
            require(remaining > 0, "total-deadline")
            timeout = min(timeout, remaining)
        env = os.environ.copy()
        for key in ("DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_TLS_VERIFY", "DOCKER_CERT_PATH",
                    "COMPOSE_FILE", "COMPOSE_PROJECT_NAME", "COMPOSE_PROFILES", "COMPOSE_ENV_FILES",
                    "COMPOSE_DISABLE_ENV_FILE"):
            env.pop(key, None)
        for key in WATCH_PIN_VARIABLES:
            env.pop(key, None)
        if overrides:
            require(set(overrides) <= WATCH_PIN_VARIABLES, "migration-pin-variables")
            env.update(overrides)
        env.pop(READY_ONLY_ENV, None)
        if ready_only:
            env[READY_ONLY_ENV] = "1"
        options = {}
        if hold_lock:
            require(self._lock_fd is not None, "unsafe-lock")
            options["pass_fds"] = (self._lock_fd,)
        if guard:
            guard()
        try:
            process = subprocess.Popen(args, cwd=directory, env=env, stdin=subprocess.DEVNULL,
                                       stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
                                       encoding="utf-8", errors="replace", start_new_session=os.name == "posix", **options)
        except OSError:
            raise WatchError(f"{operation}-failed") from None
        try:
            if guard:
                deadline = self.monotonic() + timeout
                while True:
                    try:
                        output, _ = process.communicate(timeout=min(1, max(0, deadline - self.monotonic())))
                        guard()
                        break
                    except subprocess.TimeoutExpired:
                        if self.monotonic() >= deadline:
                            raise
                        guard()
            else:
                output, _ = process.communicate(timeout=timeout)
        except subprocess.TimeoutExpired:
            self.kill_process_group(process)
            raise WatchError(f"{operation}-timeout") from None
        except BaseException:
            self.kill_process_group(process)
            raise
        require(process.returncode == 0, f"{operation}-failed")
        return output

    def kill_process_group(self, process) -> None:
        try:
            if os.name == "posix":
                os.killpg(process.pid, signal.SIGKILL)
            else:
                process.kill()  # Production разрешён только на Linux; Windows — тесты.
        except ProcessLookupError:
            pass
        remaining = 5 if self.deadline is None else min(5, max(0.01, self.deadline - self.monotonic()))
        try:
            process.communicate(timeout=remaining)
        except subprocess.TimeoutExpired:
            raise WatchError("command-cleanup-timeout") from None

    def record_result(self, result: dict) -> None:
        ResultJournal().record(result)

    def record_deployment(self, result: dict) -> None:
        ResultJournal().record_deployment(result)

    def compose(self, target: Target, args: list[str], operation: str, *, timeout: float = 30,
                paired: bool | None = None, pin_file: Path | None = None, overrides: dict | None = None) -> str:
        base = Path(target.directory)
        # Явные файлы исключают поиск Compose в родительском каталоге и влияние
        # COMPOSE_FILE; существующий стандартный override обязательно сохраняется.
        for name in ("compose.yml", "compose.yaml", "docker-compose.yaml", "compose.override.yml",
                     "compose.override.yaml", "docker-compose.override.yaml"):
            require(not (base / name).exists(), "ambiguous-compose-files")
        files = [base / "docker-compose.yml"]
        override = base / "docker-compose.override.yml"
        if override.exists():
            files.append(override)
        use_kp = self.kp_mode if paired is None else paired
        if use_kp:
            files.append(base / "docker-compose.kp.yml")
        if pin_file is not None:
            require(pin_file.parent == base and pin_file.name.startswith(".pero-kp-images-"), "kp-pin-file-path")
            files.append(pin_file)
        for path in files:
            require(path.is_file() and not path.is_symlink(), "unsafe-compose-file")
        flags = [part for path in files for part in ("-f", str(path))]
        command = DOCKER + ["compose", "--project-directory", target.directory,
                            "--project-name", target.project] + (["--profile", "kp"] if use_kp else []) + flags + args
        return self.command(command, operation, timeout=timeout, directory=target.directory, **({"overrides": overrides} if overrides else {}))

    def compose_config(self, target: Target) -> dict:
        # В выключенном режиме выполняется тот же один config и прежние команды.
        base = json.loads(self.compose(target, ["config", "--format", "json"], "compose-config", paired=False))
        self.kp_mode = kp_enabled(base)
        return json.loads(self.compose(target, ["config", "--format", "json"], "compose-config", paired=True)) if self.kp_mode else base

    def inspect_optional_container(self, target: Target, service: str) -> dict | None:
        ids = self.compose(target, ["ps", "--all", "--quiet", service], "container-list").split()
        if not ids:
            return None
        require(len(ids) == 1 and bool(CONTAINER_RE.fullmatch(ids[0])), "container-count-mismatch")
        return self.inspect_container(target, service)

    def inspect_container(self, target: Target, service: str, *, timeout: float = 30) -> dict:
        deadline = self.monotonic() + timeout
        ids = self.compose(target, ["ps", "--all", "--quiet", service], "container-list",
                           timeout=timeout).split()
        require(len(ids) == 1 and bool(CONTAINER_RE.fullmatch(ids[0])), "container-count-mismatch")
        remaining = deadline - self.monotonic()
        require(remaining > 0, "container-inspect-timeout")
        values = json.loads(self.command(DOCKER + ["inspect", "--type", "container", ids[0]],
                                         "container-inspect", timeout=remaining))
        require(isinstance(values, list) and len(values) == 1, "container-inspect-invalid")
        return values[0]

    def inspect_image(self, target: Target) -> dict:
        values = json.loads(self.command(DOCKER + ["image", "inspect", target.image], "image-inspect"))
        require(isinstance(values, list) and len(values) == 1, "image-inspect-invalid")
        return values[0]

    def inspect_image_ref(self, reference: str) -> dict:
        require(bool(IMAGE_RE.fullmatch(reference)) or bool(re.fullmatch(
            r"ghcr\.io/navasiolau/(?:pero_crm|pero_kp_renderer)@sha256:[a-f0-9]{64}", reference)), "kp-image-reference")
        values = json.loads(self.command(DOCKER + ["image", "inspect", reference], "kp-image-inspect"))
        require(isinstance(values, list) and len(values) == 1, "image-inspect-invalid")
        return values[0]

    def remote_release(self, target: Target) -> RegistryRelease:
        # Buildx читает index/config с текущими Docker credentials, без слоёв.
        template = "{{.Manifest.Digest}} {{json .Image}}"
        output = self.command(DOCKER + ["buildx", "imagetools", "inspect", target.image, "--format", template],
                              "registry-release", timeout=20)
        try:
            digest, config = output.split(maxsplit=1)
            labels = json.loads(config)["config"]["Labels"]
            revision = labels["org.opencontainers.image.revision"]
            require(bool(IMAGE_RE.fullmatch(digest) and REVISION_RE.fullmatch(revision))
                    and labels.get("pero.ci.repository") == "navasiolau/pero_crm"
                    and labels.get("pero.ci.service") == "web", "registry-release-invalid")
        except (ValueError, KeyError, TypeError):
            raise WatchError("registry-release-invalid") from None
        return RegistryRelease(digest, revision)

    def cached_image(self, reference: str) -> dict | None:
        try:
            return self.inspect_image_ref(reference)
        except WatchError as error:
            if error.code == "kp-image-inspect-failed":
                return None
            raise

    def prepare_image(self, target: Target, reference: str, operation: str) -> None:
        require(managed_digest_reference(reference), "preparation-image-reference")
        self.require_refresh_idle(target)
        require(self.image_free_bytes() >= MIN_IMAGE_FREE_BYTES, "insufficient-image-space")
        self.start_deadline(PULL_SECONDS)
        self.enter_postcheck()
        # timeout и унаследованный flock ограничивают pull даже при гибели Python.
        self.command(["timeout", "--signal=KILL", f"{PULL_SECONDS - 5}s", *DOCKER, "pull", reference],
                     operation, timeout=PULL_SECONDS, guard=lambda: self.require_refresh_idle(target), hold_lock=True)

    def align_web_tag(self, target: Target, reference: str, desired: str, previous: str | None = None) -> None:
        tagged = self.inspect_image(target)
        image, revision = image_identity(tagged)
        if image != desired:
            if previous is None:
                # После обрыва между up и записью тега текущая проверенная пара уже работает.
                require(revision and immutable_ref(tagged, WEB_REPOSITORY), "image-tag-drift")
            else:
                require(image == previous, "image-tag-drift")
            self.command(DOCKER + ["image", "tag", reference, target.image], "web-tag", timeout=10)
            require(image_identity(self.inspect_image(target))[0] == desired, "image-tag-drift")

    def up_pair(self, target: Target, references: dict) -> None:
        services = {service: {"image": reference} for service, reference in references.items() if reference is not None}
        require("web" in services and set(services) <= ({"web", "kp-renderer"} if self.kp_mode else {"web"}),
                "kp-up-services")
        for name, service in services.items():
            repository = WEB_REPOSITORY if name == "web" else KP_REPOSITORY
            require(bool(IMAGE_RE.fullmatch(service["image"])) or bool(re.fullmatch(
                re.escape(repository) + r"@sha256:[a-f0-9]{64}", service["image"])), "kp-up-immutable-reference")
        base = Path(target.directory)
        require(base.is_dir() and not base.is_symlink() and base.resolve() == base, "kp-pin-directory")
        descriptor, name = tempfile.mkstemp(prefix=".pero-kp-images-", suffix=".json", dir=base)
        temporary = Path(name)
        created = os.fstat(descriptor)
        try:
            require(temporary.resolve().parent == Path(target.directory).resolve(), "kp-pin-file-path")
            with os.fdopen(descriptor, "w", encoding="utf-8") as stream:
                json.dump({"services": services}, stream)
            self.compose(target, ["up", "-d", "--no-deps", "--no-build", "--pull", "never", *services],
                         "kp-pair-up", timeout=60, pin_file=temporary)
        finally:
            current = temporary.lstat()
            require(base.resolve() == base and temporary.resolve().parent == base
                    and stat.S_ISREG(current.st_mode) and not temporary.is_symlink()
                    and (current.st_dev, current.st_ino) == (created.st_dev, created.st_ino), "kp-pin-file-drift")
            temporary.unlink()  # Только собственный exact-path override, не конфигурация сервера.

    def up_stable_pin(self, target: Target, references: dict, expected_config: dict, *, skip_migration: bool = False) -> None:
        require(target == target_for(target.project, target.directory)
                and {"web"} <= set(references) <= {"web", "kp-renderer"}
                and (not skip_migration or target.project == "crm-staging"),
                "migration-pin-target")
        replacements = {}
        for service, repository, key in (("web", WEB_REPOSITORY, "CRM_WATCH_WEB_IMAGE"),
                                         ("kp-renderer", KP_REPOSITORY, "CRM_WATCH_KP_IMAGE")):
            reference = references.get(service)
            if reference is None:
                continue
            require(bool(re.fullmatch(re.escape(repository) + r"@sha256:[0-9a-f]{64}", reference))
                    or (target.project == "crm-staging" and bool(IMAGE_RE.fullmatch(reference))),
                    "migration-pin-reference")
            replacements[key] = reference
        expected_skip = "1" if skip_migration else "0"
        if target.project == "crm-staging":
            replacements["CRM_WATCH_SKIP_MIGRATION"] = expected_skip
        config = json.loads(self.compose(target, ["config", "--format", "json"], "migration-pin-config", overrides=replacements))
        services = config.get("services", {})
        require(all(services.get(key, {}).get("image") == value for key, value in references.items() if value is not None)
                and str(services.get("web", {}).get("environment", {}).get("PERO_DB_SKIP_MIGRATION")) == expected_skip,
                "migration-pin-config-refused")
        if target.project == "crm":
            # Production pin меняет только image, прочие настройки берутся из проверенного Compose.
            expected_services = {
                name: {**service, "image": references[name]} if references.get(name) is not None else service
                for name, service in expected_config["services"].items()
            }
            require(config == {**expected_config, "services": expected_services}, "migration-pin-config-drift")
        self.compose(target, ["up", "-d", "--no-deps", "--no-build", "--pull", "never", *[key for key, value in references.items() if value]],
                     "migration-pinned-up", timeout=60, overrides=replacements)

    def remove_created_renderer(self, target: Target, image: str, config: dict) -> None:
        current = self.inspect_optional_container(target, "kp-renderer")
        if current is None:
            return
        check_renderer_container(current, target, config, allow_stopped=True)
        require(current["Image"] == image, "kp-created-renderer-drift")
        self.command(DOCKER + ["rm", "--force", current["Id"]], "kp-created-renderer-remove")

    def migration_target(self, target: Target, config: dict, db: dict) -> tuple[str, str, str, str, str]:
        db_config = config["services"]["db"]
        declared = db_config.get("networks") or {}
        require(len(declared) == 1, "migration-network-config")
        key = next(iter(declared))
        network = config.get("networks", {}).get(key, {})
        name = network.get("name")
        require(isinstance(name, str) and name and network.get("internal") is True
                and key in config["services"]["web"].get("networks", {}), "migration-network-config")
        endpoint = db.get("NetworkSettings", {}).get("Networks", {}).get(name) or {}
        network_id, address = endpoint.get("NetworkID", ""), endpoint.get("IPAddress", "")
        try:
            address = str(ipaddress.IPv4Address(address))
        except ValueError:
            raise WatchError("migration-database-address") from None
        require(bool(CONTAINER_RE.fullmatch(network_id)) and "db" in (endpoint.get("Aliases") or []), "migration-database-network")
        inspected = json.loads(self.command(DOCKER + ["network", "inspect", network_id], "migration-network-inspect", timeout=10))
        require(isinstance(inspected, list) and len(inspected) == 1, "migration-network-identity")
        actual = inspected[0]
        labels = actual.get("Labels") or {}
        member = (actual.get("Containers") or {}).get(db["Id"], {})
        require(actual.get("Id") == network_id and actual.get("Name") == name and actual.get("Internal") is True
                and labels.get("com.docker.compose.project") == target.project
                and labels.get("com.docker.compose.network") == key
                and member.get("Name") == f"{target.project}-db-1"
                and str(member.get("IPv4Address", "")).split("/", 1)[0] == address, "migration-network-identity")
        declared_env = db_config.get("environment") or {}
        current_env = container_environment(db)
        database, role = declared_env.get("POSTGRES_DB"), declared_env.get("POSTGRES_USER")
        require(all(isinstance(value, str) and re.fullmatch(r"[A-Za-z_][A-Za-z0-9_-]{0,62}", value) for value in (database, role))
                and current_env.get("POSTGRES_DB") == database and current_env.get("POSTGRES_USER") == role, "migration-database-identity")
        web_env = config["services"]["web"].get("environment", {})
        require(database == "crm" and web_env.get("PERO_DB_MIGRATION_DATABASE") == database and web_env.get("PERO_DB_MIGRATOR_ROLE") == role, "migration-role-mismatch")
        web_role = bound_database_url(web_env.get("DATABASE_URL"), database)
        require(web_role != role, "migration-web-role-is-owner")
        return network_id, name, address, database, role

    def migration_credentials(self, target: Target) -> Path:
        base = Path(target.directory)
        info = base.lstat()
        require(base.resolve() == base and stat.S_ISDIR(info.st_mode) and info.st_uid == 0
                and not (stat.S_IMODE(info.st_mode) & 0o022), "migration-directory-unsafe")
        path = base / ".pero-migrator.env"
        try:
            info = path.lstat()
        except OSError:
            raise WatchError("migration-env-unsafe") from None
        require(stat.S_ISREG(info.st_mode) and info.st_uid == info.st_gid == 0 and info.st_nlink == 1
                and stat.S_IMODE(info.st_mode) == 0o400 and 0 < info.st_size <= 4096, "migration-env-unsafe")
        return path

    def cleanup_migrator(self, name: str, nonce: str, image: str, network_name: str, network_id: str) -> None:
        ids = self.command(DOCKER + ["ps", "--all", "--no-trunc", "--quiet", "--filter", f"name=^/{name}$"],
                           "migration-container-find", timeout=4).split()
        if not ids:
            return
        require(len(ids) == 1 and bool(CONTAINER_RE.fullmatch(ids[0])), "migration-container-identity")
        checked = json.loads(self.command(DOCKER + ["inspect", "--type", "container", ids[0]], "migration-container-inspect", timeout=4))
        require(isinstance(checked, list) and len(checked) == 1, "migration-container-identity")
        value = checked[0]
        endpoint = value.get("NetworkSettings", {}).get("Networks", {})
        require(value.get("Id") == ids[0] and value.get("Name") == f"/{name}" and value.get("Image") == image
                and value.get("Config", {}).get("Labels", {}).get("pero.crm.migration") == nonce
                and value.get("HostConfig", {}).get("NetworkMode") == network_id
                and (not endpoint or (set(endpoint) == {network_name} and endpoint[network_name].get("NetworkID") in ("", network_id)))
                and len(value.get("Mounts", [])) == 1
                and value["Mounts"][0].get("Destination") == "/run/pero-crm/migrator.env"
                and value["Mounts"][0].get("RW") is False, "migration-container-identity")
        self.command(DOCKER + ["rm", "--force", ids[0]], "migration-container-remove", timeout=5)

    def migrate_web(self, target: Target, config: dict, expected_db: tuple, reference: str, image: str) -> None:
        require(migration_enabled(config, target), "migration-mode-refused")
        require(image_identity(self.inspect_image_ref(reference))[0] == image, "migration-image-drift")
        db = self.inspect_container(target, "db")
        require(database_snapshot(db, target, config) == expected_db, "database-drift")
        network_id, network_name, address, database, role = self.migration_target(target, config, db)
        credentials = self.migration_credentials(target)
        nonce = uuid.uuid4().hex
        name = f"{target.project}-migrate-{nonce}"
        reserve = self.postcheck_reserve
        try:
            self.postcheck_reserve = reserve + 18
            container_id = self.command(DOCKER + ["create", "--pull", "never", "--name", name,
                "--label", f"pero.crm.migration={nonce}", "--network", network_id, "--add-host", f"db:{address}",
                "--log-driver", "none", "--no-healthcheck", "--security-opt", "no-new-privileges", "--entrypoint", "node",
                "--mount", f"type=bind,source={credentials},target=/run/pero-crm/migrator.env,readonly",
                "--env", "PERO_DB_ENFORCE_RUNTIME=1", "--env", "PERO_DB_MIGRATE_ON_START=1",
                "--env", f"DATABASE_URL={self.non_secret_runtime_url(config, database)}",
                "--env", f"PERO_DB_MIGRATOR_ROLE={role}", "--env", f"PERO_DB_MIGRATION_DATABASE={database}",
                "--env", f"PERO_MIGRATION_EXPECTED_DB_IP={address}",
                reference, "apps/web/runtime-migrate.mjs"], "migration-container-create", timeout=20).strip()
            require(bool(CONTAINER_RE.fullmatch(container_id)), "migration-container-identity")
            self.command(DOCKER + ["start", "--attach", container_id], "migration-deploy", timeout=80)
            exit_code = self.command(DOCKER + ["inspect", "--format", "{{.State.ExitCode}}", "--type", "container", container_id],
                                     "migration-exit-status", timeout=5).strip()
            require(exit_code == "0", "migration-deploy-failed")
        finally:
            self.postcheck_reserve = reserve
            self.cleanup_migrator(name, nonce, image, network_name, network_id)

    @staticmethod
    def non_secret_runtime_url(config: dict, database: str) -> str:
        role = bound_database_url(config["services"]["web"]["environment"]["DATABASE_URL"], database)
        return f"postgresql://{role}:not-used@db:5432/{database}"

    def up(self, target: Target, reference: str) -> None:
        self.up_pair(target, {"web": reference})

    monotonic = staticmethod(time.monotonic)
    sleep = staticmethod(time.sleep)


class ResultJournal:
    """W07 перехватывает stdout, поэтому итог отдельно сохраняется на сервере."""

    def __init__(self, state=Path("/var/lib/pero-crm-deploy"),
                 log=Path("/var/log/pero-crm-deploy.jsonl"), *, owner_uid=0):
        self.state, self.log, self.owner_uid = Path(state), Path(log), owner_uid

    def check_file(self, info) -> None:
        require(stat.S_ISREG(info.st_mode) and info.st_uid == self.owner_uid
                and info.st_nlink == 1, "unsafe-journal-file")
        if os.name == "posix":
            require(stat.S_IMODE(info.st_mode) == 0o600, "unsafe-journal-mode")

    def snapshot_path(self, name: str) -> Path:
        self.state.mkdir(mode=0o700, exist_ok=True)
        info = self.state.lstat()
        require(stat.S_ISDIR(info.st_mode) and info.st_uid == self.owner_uid,
                "unsafe-journal-directory")
        if os.name == "posix":
            require(stat.S_IMODE(info.st_mode) == 0o700, "unsafe-journal-directory-mode")
        snapshot = self.state / name
        if snapshot.exists() or snapshot.is_symlink():
            self.check_file(snapshot.lstat())
        return snapshot

    def record(self, result: dict) -> None:
        snapshot = self.snapshot_path("result.json")
        entry = {"at": datetime.datetime.now(datetime.timezone.utc).isoformat(), **result}
        content = (json.dumps(entry, ensure_ascii=False) + "\n").encode("utf-8")
        flags = os.O_WRONLY | os.O_APPEND | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0)
        fd = os.open(self.log, flags, 0o600)
        with os.fdopen(fd, "ab") as stream:
            self.check_file(os.fstat(stream.fileno()))
            stream.write(content)
            stream.flush()
            os.fsync(stream.fileno())
        self.atomic_snapshot(snapshot, content)

    def record_deployment(self, result: dict) -> None:
        self.atomic_snapshot(self.snapshot_path("deployment.json"),
                             (json.dumps(result, ensure_ascii=False) + "\n").encode("utf-8"))

    def atomic_snapshot(self, snapshot: Path, content: bytes) -> None:
        fd, temporary = tempfile.mkstemp(prefix=f".{snapshot.stem}-", dir=self.state)
        try:
            with os.fdopen(fd, "wb") as stream:
                self.check_file(os.fstat(stream.fileno()))
                stream.write(content)
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(temporary, snapshot)
            if os.name == "posix":
                directory_fd = os.open(self.state, os.O_RDONLY | os.O_DIRECTORY)
                try:
                    os.fsync(directory_fd)
                finally:
                    os.close(directory_fd)
        finally:
            if os.path.exists(temporary):
                os.unlink(temporary)  # Только собственный временный snapshot.


def run(runtime, emit=print, *, allow_prepare=True) -> int:
    try:
        result = watch(runtime, allow_prepare=allow_prepare)
    except WatchError as error:
        result = {**error.context, "status": "error", "error": error.code}
    except Exception:
        # Traceback/config/stderr могут содержать пароли, поэтому только код.
        result = {"status": "error", "error": "unexpected-error"}
    # Не создавать журнал на произвольном хосте/в неверном каталоге.
    if result.get("project") in ("crm", "crm-staging") and result["status"] != "busy":
        try:
            runtime.record_result(result)
        except (WatchError, OSError):
            result = {**result, "status": "error", "error": result.get("error", "journal-failed"),
                      "journal_error": "journal-failed"}
    emit(result)
    return 1 if result["status"] == "error" else 0


def run_preparation(runtime, descriptor: int) -> int:
    target = target_for(runtime.hostname(), runtime.cwd())
    with runtime.inherit_lock(target, descriptor):
        ready = prepare_images(runtime, target)
    if ready:
        runtime.request_activation(target)
    return 0 if ready else 1


def preview_image_retention(runtime, emit=print) -> int:
    """Только metadata и измерение места; никакого pull/up/rm и записи журнала."""
    runtime.start_deadline(60)
    target = target_for(runtime.hostname(), runtime.cwd())
    with runtime.lock(target) as acquired:
        if not acquired:
            emit({"status": "busy", "project": target.project})
            return 0
        config = runtime.compose_config(target)
        check_config(config, target)
        before = database_snapshot(runtime.inspect_container(target, "db"), target, config)
        web = runtime.inspect_container(target, "web")
        check_container(web, target, "web")
        current = {"web": web["Image"]}
        if kp_enabled(config):
            renderer = runtime.inspect_optional_container(target, "kp-renderer")
            if renderer is not None:
                check_renderer_container(renderer, target, config)
                current["kp-renderer"] = renderer["Image"]
        plan = image_retention_plan(runtime.image_cache_snapshot(target), current)
        free = runtime.image_free_bytes()
        runtime.enter_postcheck()
        require(database_snapshot(runtime.inspect_container(target, "db"), target, config) == before, "database-drift")
        emit({"status": "dry-run", "project": target.project, "freeBytes": free, "minimumFreeBytes": MIN_IMAGE_FREE_BYTES,
              "protectedVersions": plan["versions"], "protectedImages": plan["protected"],
              "candidateImages": [row["id"] for row in plan["candidates"]], "reason": plan["reason"]})
        return 0


def main() -> int:
    def emit(result):
        print(json.dumps({"at": datetime.datetime.now(datetime.timezone.utc).isoformat(), **result},
                         ensure_ascii=False), flush=True)

    arguments = sys.argv[1:]
    if arguments:
        try:
            if arguments == ["--image-retention-dry-run"]:
                return preview_image_retention(DockerRuntime(), emit)
            require(len(arguments) == 2 and arguments[0] == "--prepare-images"
                    and bool(re.fullmatch(r"[0-9]{1,7}", arguments[1])), "unknown-watcher-option")

            def terminate(_signal, _frame):
                raise WatchError("preparation-interrupted")

            signal.signal(signal.SIGTERM, terminate)
            return run_preparation(DockerRuntime(), int(arguments[1]))
        except WatchError as error:
            emit({"status": "error", "error": error.code})
            return 1
        except Exception:
            emit({"status": "error", "error": "watcher-command-failed"})
            return 1
    return run(DockerRuntime(), emit, allow_prepare=os.environ.get(READY_ONLY_ENV) != "1")


if __name__ == "__main__":
    raise SystemExit(main())
