import { z } from "zod";

// Project groups: a project belongs to at most one group, identified by its user-visible name.
// Daemons that do not implement groups omit `projectGroupName` and the `projectGroups` capability.

export const ProjectGroupNameSchema = z.string().nullable().optional();

export const ProjectGroupSetRequestSchema = z.object({
  type: z.literal("project.group.set.request"),
  projectId: z.string(),
  // Null, empty or blank removes the project from its group.
  groupName: z.string().nullable(),
  requestId: z.string(),
});

export const ProjectGroupSetResponseSchema = z.object({
  type: z.literal("project.group.set.response"),
  payload: z.object({
    requestId: z.string(),
    projectId: z.string(),
    accepted: z.boolean(),
    groupName: z.string().nullable(),
    error: z.string().nullable(),
  }),
});

export type ProjectGroupSetRequest = z.infer<typeof ProjectGroupSetRequestSchema>;
export type ProjectGroupSetResponse = z.infer<typeof ProjectGroupSetResponseSchema>;
