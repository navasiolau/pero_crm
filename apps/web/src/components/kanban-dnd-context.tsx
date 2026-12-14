"use client";

import { DndContext, type DragStartEvent } from "@dnd-kit/core";
import { useLayoutEffect, useRef, type ComponentProps } from "react";
import { suspendKanbanSnap, trackDragReturn } from "@/lib/kanban-scroll-snap";
import { reflectKanbanScroll } from "@/lib/kanban-scroll-sync";

function capture(event: DragStartEvent) {
  const target = event.activatorEvent.target;
  const board = target instanceof Element ? target.closest<HTMLElement>('[data-slot="kanban-scroll"]') : null;
  if (!board) return;
  const left = board.scrollLeft, top = window.scrollY, x = window.scrollX;
  const url = location.href;
  let active = true;
  let frame = 0;
  let stopped = false;
  const controller = new AbortController();
  const options = { passive: true, capture: true, signal: controller.signal };
  // Привязка к ID здесь переместила бы экран вслед за карточкой в другую колонку.
  function restore() {
    if (active || stopped || !board?.isConnected || location.href !== url) return;
    if (board.scrollLeft !== left) board.scrollTo({ left, behavior: "instant" });
    reflectKanbanScroll(board.closest("[data-kanban-scroll-area]")?.querySelector<HTMLElement>("[data-kanban-scrollbar]"), board.scrollLeft);
    if (window.scrollY !== top || window.scrollX !== x)
      window.scrollTo({ top, left: x, behavior: "instant" });
  }
  function stop() {
    stopped = true;
    cancelAnimationFrame(frame);
    controller.abort();
    observer.disconnect();
  }
  function manual(event: Event) {
    if (event.target instanceof Element && event.target.closest('[role="dialog"],[role="alertdialog"]')) return;
    stop();
  }
  const observer = new ResizeObserver(restore);
  function finish() {
    if (!board || stopped) return;
    active = false;
    trackDragReturn(board, stop, controller.signal);
    suspendKanbanSnap(board);
    restore();
    // Последний кадр автопрокрутки и последующая отрисовка ответа сервера.
    frame = requestAnimationFrame(restore);
    observer.observe(board);
    for (const type of ["pointerdown", "wheel", "touchstart", "keydown"]) window.addEventListener(type, manual, options);
  }
  return { finish, restore, stop };
}

/** Пользовательский жест прекращает возврат даже при запоздалом ответе сервера. */
export function KanbanDndContext({ onDragStart, onDragEnd, onDragCancel, ...props }: ComponentProps<typeof DndContext>) {
  const position = useRef<ReturnType<typeof capture>>(undefined);
  useLayoutEffect(() => { position.current?.restore(); });
  useLayoutEffect(() => () => position.current?.stop(), []);
  return <DndContext {...props}
    onDragStart={event => {
      position.current?.stop();
      position.current = capture(event);
      onDragStart?.(event);
    }}
    onDragEnd={event => { position.current?.finish(); onDragEnd?.(event); }}
    onDragCancel={event => { position.current?.finish(); onDragCancel?.(event); }}
  />;
}
