import { createContext, useContext, useEffect, useRef, type ReactNode } from "react";
import { createAudioEngine } from "@/audio";
import type { AudioEngine } from "@/audio";

const AudioEngineContext = createContext<AudioEngine | null>(null);

/** The app's shared playback engine (plugin `audio.play`, the settings playback test). */
export function useAudioEngineOptional(): AudioEngine | null {
  return useContext(AudioEngineContext);
}

interface AudioEngineProviderProps {
  children: ReactNode;
}

export function AudioEngineProvider({ children }: AudioEngineProviderProps) {
  const engineRef = useRef<AudioEngine | null>(null);
  if (!engineRef.current) {
    // Playback only: nothing starts capture on this engine (dictation owns its own).
    engineRef.current = createAudioEngine({
      onCaptureData: () => {},
      onVolumeLevel: () => {},
      onError: (error) => {
        console.error("[AudioEngine] Error:", error);
      },
    });
  }
  const engine = engineRef.current;

  useEffect(() => {
    return () => {
      void engine.destroy().catch((error) => {
        console.error("[AudioEngineProvider] Failed to destroy audio engine", error);
      });
    };
  }, [engine]);

  return <AudioEngineContext.Provider value={engine}>{children}</AudioEngineContext.Provider>;
}
