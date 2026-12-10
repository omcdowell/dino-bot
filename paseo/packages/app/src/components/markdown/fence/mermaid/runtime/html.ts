import { useEffect, useState } from "react";
import { readTextAsset } from "@/on-demand/text-asset";
import MERMAID_RUNTIME_ASSET from "./mermaid-runtime.html";

// The runtime document is a Metro asset (build-runtime.mjs writes it), read the first time a diagram
// appears: on web a separate download, on native a file in the app. Never part of the JS bundle.

export type MermaidRuntimeHtml =
  | { status: "loading" }
  | { status: "ready"; html: string }
  | { status: "failed" };

export function useMermaidRuntimeHtml(): MermaidRuntimeHtml {
  const [state, setState] = useState<MermaidRuntimeHtml>({ status: "loading" });
  useEffect(() => {
    let live = true;
    readTextAsset(MERMAID_RUNTIME_ASSET).then(
      (html) => live && setState({ status: "ready", html }),
      (error: unknown) => {
        console.warn("[mermaid] runtime failed to load", error);
        if (live) setState({ status: "failed" });
      },
    );
    return () => {
      live = false;
    };
  }, []);
  return state;
}
