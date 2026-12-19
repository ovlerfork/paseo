import { useCallback, useMemo, useSyncExternalStore } from "react";
import { Text, View, type GestureResponderEvent } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { create } from "zustand";
import FolderPlus from "lucide-react-native/icons/folder-plus";
import Pencil from "lucide-react-native/icons/pencil";
import { ProjectGroupsSheet } from "@/components/project-groups-sheet";
import {
  SidebarExpansionMenuContent,
  useSidebarExpansionStrings,
} from "@/components/sidebar/sidebar-expansion-menu";
import { ContextMenu, ContextMenuTrigger } from "@/components/ui/context-menu";
import { PressHighlight } from "@/components/ui/press-highlight";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { isWeb } from "@/constants/platform";
import type { SidebarProjectEntry } from "@/hooks/use-sidebar-workspaces-list";
import { useHostFeatureMap } from "@/runtime/host-features";
import { useSidebarViewStore } from "@/stores/sidebar-view-store";
import type { Theme } from "@/styles/theme";
import { useSidebarDisplayModel, useSidebarModelStores } from "./model-provider";
import { usePlacementGroupNames } from "./project-group-names";
import { placementKey, projectGroupNameForHosts, type ProjectGroupHeader } from "./project-groups";

const ThemedFolderPlus = withUnistyles(FolderPlus);
const ThemedPencil = withUnistyles(Pencil);
const foregroundMutedColorMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

interface ProjectGroupsEditorState {
  /** Undefined while the editor is closed; null for a new group. */
  editingGroupName: string | null | undefined;
  open: (groupName: string | null) => void;
  close: () => void;
}

const useProjectGroupsEditorStore = create<ProjectGroupsEditorState>()((set) => ({
  editingGroupName: undefined,
  open: (groupName) => set({ editingGroupName: groupName }),
  close: () => set({ editingGroupName: undefined }),
}));

/** Which hosts of the listed projects can save groups. */
function useGroupCapableHosts(projects: readonly SidebarProjectEntry[]) {
  const serverIds = useMemo(
    () =>
      Array.from(
        new Set(projects.flatMap((project) => project.hosts.map((host) => host.serverId))),
      ),
    [projects],
  );
  return useHostFeatureMap(serverIds, "projectGroups");
}

const subscribeNever = () => () => {};

/** The group editor, opened from the Workspaces header or a group folder header. */
export function ProjectGroupsEditor() {
  const editingGroupName = useProjectGroupsEditorStore((state) => state.editingGroupName);
  const close = useProjectGroupsEditorStore((state) => state.close);
  const { displayStore } = useSidebarModelStores();
  const getAllProjects = useCallback(() => displayStore.getSnapshot().allProjects, [displayStore]);
  // Follows the project list only while open, so a closed editor does not re-render the list.
  const allProjects = useSyncExternalStore(
    editingGroupName === undefined ? subscribeNever : displayStore.subscribe,
    getAllProjects,
    getAllProjects,
  );
  const groupNameByPlacement = usePlacementGroupNames(allProjects);
  const capableHosts = useGroupCapableHosts(allProjects);
  const editorProjects = useMemo(
    () =>
      allProjects.map((project) => ({
        viewKey: project.viewKey,
        projectName: project.projectName,
        iconWorkingDir: project.iconWorkingDir,
        groupName: projectGroupNameForHosts(project.hosts, groupNameByPlacement),
        hosts: project.hosts.map((host) => ({
          serverId: host.serverId,
          projectId: host.projectId,
          extraProjectIds: host.extraProjectIds,
          groupName: groupNameByPlacement.get(placementKey(host)) ?? null,
        })),
      })),
    [allProjects, groupNameByPlacement],
  );

  return (
    <ProjectGroupsSheet
      visible={editingGroupName !== undefined}
      initialGroupName={editingGroupName ?? null}
      projects={editorProjects}
      capableHosts={capableHosts}
      onClose={close}
    />
  );
}

/** "New project group" in the Workspaces header, while projects are grouped by project. */
export function NewProjectGroupAction() {
  const open = useProjectGroupsEditorStore((state) => state.open);
  const projectMode = useSidebarViewStore((state) => state.groupMode === "project");
  const { allProjects } = useSidebarDisplayModel();
  const capableHosts = useGroupCapableHosts(allProjects);
  const canCreateGroup = Array.from(capableHosts.values()).some(Boolean);
  const handlePress = useCallback(() => open(null), [open]);
  if (!projectMode || !canCreateGroup) return null;
  return <NewProjectGroupButton onPress={handlePress} />;
}

/** Click creates a group; right click (long press on touch) opens the sidebar expansion settings. */
export function NewProjectGroupButton({ onPress }: { onPress: () => void }) {
  const strings = useSidebarExpansionStrings();
  return (
    <ContextMenu>
      <Tooltip delayDuration={300}>
        <TooltipTrigger asChild>
          <ContextMenuTrigger
            accessibilityRole="button"
            accessibilityLabel={strings.trigger}
            hitSlop={6}
            onPress={onPress}
            style={styles.iconButton}
            testID="sidebar-create-project-group"
          >
            <ThemedFolderPlus size={14} uniProps={foregroundMutedColorMapping} />
          </ContextMenuTrigger>
        </TooltipTrigger>
        <TooltipContent side="bottom" align="center" offset={8}>
          <Text style={styles.tooltipText}>{strings.trigger}</Text>
        </TooltipContent>
      </Tooltip>
      <SidebarExpansionMenuContent />
    </ContextMenu>
  );
}

/** A group folder header's workspace counts and edit button. */
export function ProjectGroupHeaderActions({ group }: { group: ProjectGroupHeader }) {
  const open = useProjectGroupsEditorStore((state) => state.open);
  const { name, counts } = group;
  const handleEdit = useCallback(
    (event: GestureResponderEvent) => {
      // The header behind it folds the group.
      event.stopPropagation();
      open(name);
    },
    [name, open],
  );

  return (
    <View style={styles.row}>
      <Text
        style={styles.count}
        accessibilityLabel={`${counts.attention} awaiting review, ${counts.needsInput} need input, ${counts.running} working, ${counts.projects} repositories`}
      >
        {counts.attention > 0 ? (
          <>
            <Text style={styles.attentionCount}>{counts.attention}</Text>/
          </>
        ) : null}
        {counts.needsInput > 0 ? (
          <>
            <Text style={styles.needsInputCount}>{counts.needsInput}</Text>/
          </>
        ) : null}
        {counts.running > 0 ? (
          <>
            <Text style={styles.runningCount}>{counts.running}</Text>/
          </>
        ) : null}
        {counts.projects}
      </Text>
      <Tooltip delayDuration={300}>
        <TooltipTrigger asChild>
          <PressHighlight
            accessibilityRole={isWeb ? undefined : "button"}
            accessibilityLabel={`Edit ${name}`}
            hitSlop={6}
            onPress={handleEdit}
            style={styles.iconButton}
            testID={`sidebar-edit-project-group-${name}`}
          >
            <ThemedPencil size={14} uniProps={foregroundMutedColorMapping} />
          </PressHighlight>
        </TooltipTrigger>
        <TooltipContent side="top" align="center" offset={8}>
          <Text style={styles.tooltipText}>Edit group</Text>
        </TooltipContent>
      </Tooltip>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    flexShrink: 0,
  },
  count: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  attentionCount: { color: theme.colors.statusDotSuccess },
  needsInputCount: { color: theme.colors.statusDotWarning },
  runningCount: { color: theme.colors.statusDotRunning },
  iconButton: {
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
