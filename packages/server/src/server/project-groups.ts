import { getErrorMessageOr } from "@getpaseo/protocol/error-utils";
import type {
  ProjectGroupSetRequest,
  ProjectGroupSetResponse,
} from "@getpaseo/protocol/project-groups";
import type { ProjectUpdate } from "./workspace-reconciliation-service.js";
import type { ProjectRegistry } from "./workspace-registry.js";

// Group membership is the `groupName` of the project record in projects.json. Updating the record
// publishes a project mutation, which already re-sends the descriptors of the project's workspaces
// to every session that observes them; only the project descriptor is sent here.
export async function setProjectGroup(
  request: ProjectGroupSetRequest,
  projectRegistry: Pick<ProjectRegistry, "update">,
  session: { emitProjectUpdate(update: ProjectUpdate): Promise<void> },
  reply: (response: ProjectGroupSetResponse) => void,
): Promise<void> {
  const groupName = request.groupName?.trim() || null;
  const respond = (accepted: boolean, error: string | null) =>
    reply({
      type: "project.group.set.response",
      payload: {
        requestId: request.requestId,
        projectId: request.projectId,
        accepted,
        groupName: accepted ? groupName : null,
        error,
      },
    });

  try {
    const updated = await projectRegistry.update(request.projectId, (record) => ({
      ...record,
      groupName,
      updatedAt: new Date().toISOString(),
    }));
    if (!updated) {
      respond(false, "Project not found");
      return;
    }
    respond(true, null);
    await session.emitProjectUpdate({ kind: "upsert", project: updated });
  } catch (error) {
    respond(false, getErrorMessageOr(error, "Failed to update project group"));
  }
}
