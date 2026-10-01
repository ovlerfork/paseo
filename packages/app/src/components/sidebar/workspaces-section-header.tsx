import { useMemo } from "react";
import { Pressable, Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import FolderPlus from "lucide-react-native/icons/folder-plus";
import {
  SIDEBAR_DISPLAY_MENU_TRIGGER_SIZE,
  SidebarDisplayPreferencesMenu,
} from "@/components/sidebar/display-preferences/menu";
import { trailingRailMargin } from "@/components/sidebar/sidebar-metrics";
import { SidebarSectionHeader } from "@/components/sidebar/sidebar-section-header";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useSidebarCollapsedSectionsStore } from "@/stores/sidebar-collapsed-sections-store";
import type { Theme } from "@/styles/theme";

const ThemedFolderPlus = withUnistyles(FolderPlus);
const workspaceHeaderIconColor = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

/**
 * The Workspaces section header. It carries the display menu, which is the way back out of a
 * filter, so a list that a filter emptied still shows it. `ruled` is false when nothing sits
 * above it in the list and the nav separator already draws the line.
 */
export function WorkspacesSectionHeader({
  ruled,
  onCreateProjectGroup,
}: {
  ruled: boolean;
  onCreateProjectGroup?: () => void;
}) {
  const collapsed = useSidebarCollapsedSectionsStore((state) => state.collapsedWorkspaces);
  const toggle = useSidebarCollapsedSectionsStore((state) => state.toggleWorkspacesCollapsed);
  const actions = useMemo(
    () =>
      onCreateProjectGroup ? (
        <>
          <NewProjectGroupAction onPress={onCreateProjectGroup} />
          {displayMenuAction}
        </>
      ) : (
        displayMenuAction
      ),
    [onCreateProjectGroup],
  );
  return (
    <SidebarSectionHeader
      title="Workspaces"
      collapsed={collapsed}
      onToggle={toggle}
      ruled={ruled}
      testID="sidebar-workspaces-section-header"
      actions={actions}
    />
  );
}

function NewProjectGroupAction({ onPress }: { onPress: () => void }) {
  return (
    <Tooltip delayDuration={300}>
      <TooltipTrigger asChild>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="New project group"
          hitSlop={6}
          onPress={onPress}
          style={styles.actionButton}
          testID="sidebar-create-project-group"
        >
          <ThemedFolderPlus size={14} uniProps={workspaceHeaderIconColor} />
        </Pressable>
      </TooltipTrigger>
      <TooltipContent side="bottom" align="center" offset={8}>
        <Text style={styles.tooltipText}>New project group</Text>
      </TooltipContent>
    </Tooltip>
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
  // The menu's icon sits on the trailing glyph rail with the group chevrons and row kebabs.
  railSlot: {
    marginRight: trailingRailMargin({
      touch: SIDEBAR_DISPLAY_MENU_TRIGGER_SIZE,
      pointer: SIDEBAR_DISPLAY_MENU_TRIGGER_SIZE,
    }),
  },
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
