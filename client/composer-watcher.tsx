import {
  type PluginComposerPillItemProps,
  useComposers,
} from "@getpaseo/plugin/client";
import { useEffect, useState } from "react";
import { applySmartListOnNewline } from "./list-engine";

let smartListEnabled = true;
const enabledListeners = new Set<() => void>();

export function isSmartListEnabled(): boolean {
  return smartListEnabled;
}

export function toggleSmartListEnabled(): boolean {
  smartListEnabled = !smartListEnabled;
  for (const listener of enabledListeners) {
    listener();
  }
  return smartListEnabled;
}

function useSmartListEnabled(): boolean {
  const [enabled, setEnabled] = useState(smartListEnabled);
  useEffect(() => {
    const onChange = () => setEnabled(smartListEnabled);
    enabledListeners.add(onChange);
    return () => {
      enabledListeners.delete(onChange);
    };
  }, []);
  return enabled;
}

// Track last seen prompt per agentId across mounts so multiple mounted
// instances or re-renders never double-apply a list continuation.
const lastPromptByAgent = new Map<string, string>();

export function SmartListWatcher({ agentId }: PluginComposerPillItemProps) {
  const enabled = useSmartListEnabled();
  const [composer] = useComposers({ agentId });
  const prompt = composer?.prompt;

  useEffect(() => {
    if (!composer || prompt === undefined) return;

    const prev = lastPromptByAgent.get(agentId);
    if (prev === undefined) {
      lastPromptByAgent.set(agentId, prompt);
      return;
    }

    if (prev === prompt) {
      return;
    }

    if (!enabled) {
      lastPromptByAgent.set(agentId, prompt);
      return;
    }

    const result = applySmartListOnNewline(prev, prompt);
    if (!result) {
      lastPromptByAgent.set(agentId, prompt);
      return;
    }

    // Record the transformed prompt before writing so the resulting re-render
    // is recognized as our own update.
    lastPromptByAgent.set(agentId, result.text);
    composer.setPrompt(result.text);
    void composer
      .focus({ selection: { start: result.cursor, end: result.cursor } })
      .catch(() => {});
  }, [agentId, composer, enabled, prompt]);

  return null;
}
