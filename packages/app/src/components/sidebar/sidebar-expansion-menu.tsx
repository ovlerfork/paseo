import { useCallback, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { isNative } from "@/constants/platform";
import { useSidebarExpansionStore } from "@/stores/sidebar-expansion-store";

// Kept out of the shared locale catalogs, which every locale must mirror key for key.
// Locales without their own copy use English.
const STRINGS = {
  en: {
    title: "Sidebar expansion",
    idle: "Default behavior",
    collapsed: "Collapse idle sections",
    expanded: "Expand idle sections",
    automatic: "Automatically expand when",
    running: "Tasks are running",
    needsInput: "Tasks need input",
    attention: "Tasks need attention",
    reset: "Restore defaults",
    trigger: "New project group; right-click or long press for sidebar expansion settings",
  },
  "zh-CN": {
    title: "侧边栏展开设置",
    idle: "默认行为",
    collapsed: "收起空闲分区",
    expanded: "展开空闲分区",
    automatic: "自动展开条件",
    running: "任务正在运行",
    needsInput: "任务等待输入",
    attention: "任务需要关注",
    reset: "恢复默认设置",
    trigger: "新建项目组；右键或长按配置侧边栏展开设置",
  },
};

type ExpansionOptionName = "collapsed" | "expanded" | "running" | "needsInput" | "attention";

export function useSidebarExpansionStrings() {
  const { i18n } = useTranslation();
  return i18n.language === "zh-CN" ? STRINGS["zh-CN"] : STRINGS.en;
}

/** Right click (long press on touch) on `children` opens the sidebar expansion settings. */
export function SidebarExpansionMenu({ children }: { children: ReactNode }) {
  const strings = useSidebarExpansionStrings();
  return (
    <ContextMenu>
      <ContextMenuTrigger
        contextOnly={!isNative}
        accessibilityLabel={strings.title}
        testID="sidebar-workspaces-expansion-settings"
      >
        {children}
      </ContextMenuTrigger>
      <SidebarExpansionMenuContent />
    </ContextMenu>
  );
}

export function SidebarExpansionMenuContent() {
  const strings = useSidebarExpansionStrings();
  const resetSettings = useSidebarExpansionStore((state) => state.resetSettings);
  return (
    <ContextMenuContent width={280} testID="sidebar-expansion-menu">
      <ContextMenuLabel>{strings.title}</ContextMenuLabel>
      <ContextMenuLabel>{strings.idle}</ContextMenuLabel>
      {(["collapsed", "expanded"] as const).map((idle) => (
        <ExpansionOption key={idle} option={idle} label={strings[idle]} />
      ))}
      <ContextMenuSeparator />
      <ContextMenuLabel>{strings.automatic}</ContextMenuLabel>
      {(["running", "needsInput", "attention"] as const).map((trigger) => (
        <ExpansionOption key={trigger} option={trigger} label={strings[trigger]} />
      ))}
      <ContextMenuSeparator />
      <ContextMenuItem
        onSelect={resetSettings}
        closeOnSelect={false}
        testID="sidebar-expansion-reset"
      >
        {strings.reset}
      </ContextMenuItem>
    </ContextMenuContent>
  );
}

function ExpansionOption({ option, label }: { option: ExpansionOptionName; label: string }) {
  const settings = useSidebarExpansionStore((state) => state.settings);
  const setSettings = useSidebarExpansionStore((state) => state.setSettings);
  const isIdle = option === "collapsed" || option === "expanded";
  const selected = isIdle ? settings.idle === option : settings[option];
  const onSelect = useCallback(() => {
    if (option === "collapsed" || option === "expanded") setSettings({ ...settings, idle: option });
    else setSettings({ ...settings, [option]: !settings[option] });
  }, [option, settings, setSettings]);
  return (
    <ContextMenuItem
      selected={selected}
      showSelectedCheck
      closeOnSelect={false}
      onSelect={onSelect}
      testID={`sidebar-expansion-${isIdle ? "idle-" : ""}${option}`}
    >
      {label}
    </ContextMenuItem>
  );
}
