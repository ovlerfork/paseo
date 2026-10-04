import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import FolderPlus from "lucide-react-native/icons/folder-plus";
import {
  SIDEBAR_DISPLAY_MENU_TRIGGER_SIZE,
  SidebarDisplayPreferencesMenu,
} from "@/components/sidebar/display-preferences/menu";
import { sectionActionSlot } from "@/components/sidebar/sidebar-metrics";
import { SidebarExpansionMenuContent } from "@/components/sidebar/sidebar-expansion-menu";
import { SidebarSectionHeader } from "@/components/sidebar/sidebar-section-header";
import { isNative as platformIsNative } from "@/constants/platform";
import { ContextMenu, ContextMenuTrigger } from "@/components/ui/context-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useSidebarCollapsedSectionsStore } from "@/stores/sidebar-collapsed-sections-store";
import type { Theme } from "@/styles/theme";

const ThemedFolderPlus = withUnistyles(FolderPlus);
const workspaceHeaderIconColor = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

/**
 * The Workspaces section header. It carries the display menu, which is the way back out of a
 * filter, so a list that a filter emptied still shows it. `ruled` is false when nothing sits
 * above it in the list and the nav separator already draws the line; `peek` is as on
 * `SidebarSectionHeader`.
 */
export function WorkspacesSectionHeader({
  ruled,
  peek,
  onCreateProjectGroup,
}: {
  ruled: boolean;
  peek: boolean;
  onCreateProjectGroup?: () => void;
}) {
  const isCompact = useIsCompactFormFactor();
  const { t } = useTranslation();
  const collapsed = useSidebarCollapsedSectionsStore((state) => state.collapsedWorkspaces);
  const toggle = useSidebarCollapsedSectionsStore((state) => state.toggleWorkspacesCollapsed);
  const actions = useMemo(
    () =>
      onCreateProjectGroup ? (
        <>
          <CreateProjectGroupButton onPress={onCreateProjectGroup} />
          {isCompact ? null : displayMenuAction}
        </>
      ) : isCompact ? null : (
        displayMenuAction
      ),
    [isCompact, onCreateProjectGroup],
  );
  return (
    <ContextMenu>
      <ContextMenuTrigger
        contextOnly={!platformIsNative}
        accessibilityLabel={t("sidebar.expansion.title")}
        testID="sidebar-workspaces-expansion-settings"
      >
        <SidebarSectionHeader
          title="Workspaces"
          collapsed={collapsed}
          onToggle={toggle}
          ruled={ruled}
          testID="sidebar-workspaces-section-header"
          showRule={false}
          peek={peek}
          actions={actions}
        />
      </ContextMenuTrigger>
      <SidebarExpansionMenuContent />
    </ContextMenu>
  );
}

function CreateProjectGroupButton({ onPress }: { onPress: () => void }) {
  const { t } = useTranslation();
  return (
    <ContextMenu>
      <Tooltip delayDuration={300}>
        <TooltipTrigger asChild>
          <ContextMenuTrigger
            accessibilityRole="button"
            accessibilityLabel={t("sidebar.expansion.trigger")}
            hitSlop={6}
            onPress={onPress}
            style={styles.actionButton}
            testID="sidebar-create-project-group"
          >
            <ThemedFolderPlus size={14} uniProps={workspaceHeaderIconColor} />
          </ContextMenuTrigger>
        </TooltipTrigger>
        <TooltipContent side="bottom" align="center" offset={8}>
          <Text style={styles.tooltipText}>{t("sidebar.expansion.trigger")}</Text>
        </TooltipContent>
      </Tooltip>
      <SidebarExpansionMenuContent />
    </ContextMenu>
  );
}

function DisplayMenuAction() {
  return (
    <Tooltip delayDuration={300}>
      <TooltipTrigger asChild>
        <View style={styles.railSlot}>
          <SidebarDisplayPreferencesMenu />
        </View>
      </TooltipTrigger>
      <TooltipContent side="bottom" align="center" offset={8}>
        <Text style={styles.tooltipText}>Display preferences</Text>
      </TooltipContent>
    </Tooltip>
  );
}

// One element for every render, so the header's `actions` prop keeps its identity.
const displayMenuAction = <DisplayMenuAction />;

const styles = StyleSheet.create((theme) => ({
  railSlot: sectionActionSlot(SIDEBAR_DISPLAY_MENU_TRIGGER_SIZE),
  actionButton: {
    width: 28,
    height: 28,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: theme.borderRadius.lg,
  },
  tooltipText: {
    fontSize: theme.fontSize.base,
    color: theme.colors.popoverForeground,
  },
}));
