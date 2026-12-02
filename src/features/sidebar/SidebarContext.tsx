import { createContext, useContext, useEffect, useEffectEvent, useRef } from "react";
import type { ContextMenuItem } from "../../renderer/src/components/ContextMenu";
import type { FolderId, TabId } from "../../shared/types";

export type SidebarDragContextType = {
  dragTabIdRef: React.RefObject<TabId | null>;
  dragFolderIdRef: React.RefObject<FolderId | null>;
  isDragging: boolean;
  lastSwapRef: React.RefObject<{ targetId: TabId; position: string } | null>;
  lastSwapTimeRef: React.RefObject<number>;
  lastFolderSwapRef: React.RefObject<{ targetId: FolderId | TabId; position: string } | null>;
  lastFolderSwapTimeRef: React.RefObject<number>;
  onBeforeReorderRef: React.RefObject<() => void>;
  onBeforeReorder: () => void;
  onContextMenu?: (items: ContextMenuItem[], e: React.MouseEvent) => void;
};

const SidebarDragContext = createContext<SidebarDragContextType | null>(null);

export function useSidebarDrag(): SidebarDragContextType {
  const ctx = useContext(SidebarDragContext);
  if (!ctx) throw new Error("useSidebarDrag must be used within SidebarDragProvider");
  return ctx;
}

export function SidebarDragProvider({
  isDragging,
  onDragEnd,
  onContextMenu,
  children,
}: {
  isDragging: boolean;
  onDragEnd: () => void;
  onContextMenu?: (items: ContextMenuItem[], e: React.MouseEvent) => void;
  children: React.ReactNode;
}) {
  const dragTabIdRef = useRef<TabId | null>(null);
  const dragFolderIdRef = useRef<FolderId | null>(null);
  const lastSwapRef = useRef<{ targetId: TabId; position: string } | null>(null);
  const lastSwapTimeRef = useRef(0);
  const lastFolderSwapRef = useRef<{ targetId: FolderId | TabId; position: string } | null>(null);
  const lastFolderSwapTimeRef = useRef(0);
  const onBeforeReorderRef = useRef<() => void>(() => {});

  // The element the current drag started from. Ending a drag clears it, so a
  // late dragend from an earlier drag's source can't end the next one.
  const dragSourceRef = useRef<EventTarget | null>(null);
  const endDragFromSource = useEffectEvent(() => {
    dragSourceRef.current = null;
    onDragEnd();
    dragTabIdRef.current = null;
    dragFolderIdRef.current = null;
  });

  // When React repositions the drag source DOM node mid-drag (cross-section
  // reorder), Chrome fires dragend on the detached node, so it never bubbles to
  // the document. Listen on the source node itself.
  useEffect(() => {
    const onSourceDragEnd = (e: Event) => {
      e.currentTarget?.removeEventListener("dragend", onSourceDragEnd);
      if (e.currentTarget === dragSourceRef.current) endDragFromSource();
    };
    const forgetSource = () => {
      dragSourceRef.current?.removeEventListener("dragend", onSourceDragEnd);
      dragSourceRef.current = null;
    };
    const onDragStart = (e: DragEvent) => {
      forgetSource();
      if (!e.target) return;
      dragSourceRef.current = e.target;
      e.target.addEventListener("dragend", onSourceDragEnd);
    };
    document.addEventListener("dragstart", onDragStart, true);
    return () => {
      document.removeEventListener("dragstart", onDragStart, true);
      forgetSource();
    };
  }, []);

  // Safety net for drags whose end never reaches this document: a drop outside
  // it (on a page, or outside the window) fires no drop here, which would leave
  // every tab without hover styles or its close button. Listen for drop +
  // dragend + Escape, and treat any mouse activity without a held button as the
  // end of the drag, since the browser sends no mouse events during a drag.
  useEffect(() => {
    if (!isDragging) return;
    const reset = () => {
      dragSourceRef.current = null;
      onDragEnd();
      dragTabIdRef.current = null;
      dragFolderIdRef.current = null;
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") reset();
    };
    const onMouseMove = (e: MouseEvent) => {
      if (e.buttons === 0) reset();
    };
    document.addEventListener("dragend", reset);
    document.addEventListener("drop", reset);
    document.addEventListener("keydown", onKey);
    document.addEventListener("mousemove", onMouseMove);
    document.addEventListener("mousedown", reset);
    return () => {
      document.removeEventListener("dragend", reset);
      document.removeEventListener("drop", reset);
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("mousemove", onMouseMove);
      document.removeEventListener("mousedown", reset);
    };
  }, [isDragging, onDragEnd]);

  const value: SidebarDragContextType = {
    dragTabIdRef,
    dragFolderIdRef,
    isDragging,
    lastSwapRef,
    lastSwapTimeRef,
    lastFolderSwapRef,
    lastFolderSwapTimeRef,
    onBeforeReorderRef,
    onBeforeReorder: () => onBeforeReorderRef.current(),
    onContextMenu,
  };

  return <SidebarDragContext.Provider value={value}>{children}</SidebarDragContext.Provider>;
}
