"use client";

import { useEffect, useRef, useState } from "react";
import { convertToExcalidrawElements, Excalidraw, serializeAsJSON } from "@excalidraw/excalidraw";
import type { ExcalidrawElementSkeleton } from "@excalidraw/excalidraw/data/transform";
import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";

import "@excalidraw/excalidraw/index.css";

// CSS 와 라이브러리를 편집기를 열 때만 불러오도록 분리한 컴포넌트
export default function ExcalidrawEditor({
  skeleton,
  onReady,
}: {
  skeleton: ExcalidrawElementSkeleton[];
  onReady: (serialize: () => string) => void;
}) {
  const [initialData] = useState(() => ({
    elements: convertToExcalidrawElements(skeleton, { regenerateIds: false }),
    appState: { viewBackgroundColor: "#ffffff" },
    scrollToContent: true,
  }));
  const apiRef = useRef<ExcalidrawImperativeAPI | null>(null);

  // 마운트가 끝나고 화면 크기가 정해진 뒤 전체가 보이게 맞춤
  useEffect(() => {
    const timer = window.setTimeout(() => {
      const api = apiRef.current;
      api?.scrollToContent(api.getSceneElements(), { fitToViewport: true, viewportZoomFactor: 0.9 });
    }, 300);
    return () => window.clearTimeout(timer);
  }, []);

  return (
    <Excalidraw
      initialData={initialData}
      excalidrawAPI={(api) => {
        apiRef.current = api;
        onReady(() => serializeAsJSON(api.getSceneElements(), api.getAppState(), api.getFiles(), "local"));
      }}
    />
  );
}
