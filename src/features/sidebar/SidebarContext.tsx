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

  // Detaches the dragend listener from the current drag's source. Every drag
  // end runs it, so a late dragend from an earlier drag's source can't end the
  // next one.
  const releaseDragSourceRef = useRef<(() => void) | null>(null);
  const endDrag = useEffectEvent(() => {
    releaseDragSourceRef.current?.();
    releaseDragSourceRef.current = null;
    onDragEnd();
    dragTabIdRef.current = null;
    dragFolderIdRef.current = null;
  });

  // dragend goes to the drag source. When React repositions that DOM node
  // mid-drag (cross-section reorder), Chrome fires dragend on the detached node,
  // so it never bubbles to the document. Listen on the source node itself.
  useEffect(() => {
    const onDragStart = (e: DragEvent) => {
      releaseDragSourceRef.current?.();
      releaseDragSourceRef.current = null;
      const source = e.target;
      if (!source) return;
      const onSourceDragEnd = (ev: Event) => {
        // A descendant's dragend (from an earlier drag of, say, a favicon) bubbles here too.
        if (ev.target === source) endDrag();
      };
      source.addEventListener("dragend", onSourceDragEnd);
      releaseDragSourceRef.current = () => source.removeEventListener("dragend", onSourceDragEnd);
    };
    document.addEventListener("dragstart", onDragStart, true);
    return () => {
      document.removeEventListener("dragstart", onDragStart, true);
      releaseDragSourceRef.current?.();
      releaseDragSourceRef.current = null;
    };
  }, []);

  // Safety net for drags whose end never reaches the source: a drop outside
  // this document (on a page, or outside the window) fires no drop here, which
  // would leave every tab without hover styles or its close button. Listen for
  // drop + Escape, and treat any mouse activity without a held button as the
  // end of the drag, since the browser sends no mouse events during a drag.
  useEffect(() => {
    if (!isDragging) return;
    const onEnd = () => endDrag();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") endDrag();
    };
    const onMouseMove = (e: MouseEvent) => {
      if (e.buttons === 0) endDrag();
    };
    document.addEventListener("drop", onEnd);
    document.addEventListener("keydown", onKey);
    document.addEventListener("mousemove", onMouseMove);
    document.addEventListener("mousedown", onEnd);
    return () => {
      document.removeEventListener("drop", onEnd);
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("mousemove", onMouseMove);
      document.removeEventListener("mousedown", onEnd);
    };
  }, [isDragging]);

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
