import type { PluginClientContext } from "@getpaseo/plugin/client";
import {
  isSmartListEnabled,
  SmartListWatcher,
  toggleSmartListEnabled,
} from "./client/composer-watcher";
import { installWebSmartList } from "./client/web";

export default function contribute(client: PluginClientContext) {
  const stopWeb = installWebSmartList(
    isSmartListEnabled,
    (result, afterText) => {
      const composers = client.composers?.({ focused: true });
      const focused = composers?.[0];
      if (!focused) return false;
      const current = focused.prompt ?? "";
      const beforeText = afterText.endsWith("\n")
        ? afterText.slice(0, -1)
        : afterText;
      const matches =
        current === afterText ||
        current === beforeText ||
        (current.length > 0 && afterText.startsWith(current)) ||
        (current === "" && afterText.length <= 80);
      if (!matches) return false;
      focused.setPrompt(result.text);
      void focused
        .focus({ selection: { start: result.cursor, end: result.cursor } })
        .catch(() => {});
      return true;
    },
  );

  const stopWatcher = client.addComposerPillItem({
    id: "smart-list-watcher",
    title: "Smart List",
    Component: SmartListWatcher,
  });

  const stopCommand = client.addCommandCenterItem({
    id: "toggle-smart-list",
    title: "Toggle Smart List Auto-Continue",
    icon: "ListOrdered",
    context: "global",
    keywords: ["list", "markdown", "numbered", "bullet", "列表", "编号"],
    onSelect() {
      toggleSmartListEnabled();
    },
  });

  return () => {
    stopCommand();
    stopWatcher();
    stopWeb();
  };
}
