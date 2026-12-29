import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { AgentMetric } from "@getpaseo/protocol/agent-types";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import { page, userEvent } from "vitest/browser";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { ActionRegistryProvider, createActionRegistry, createActionScopeStore } from "@/actions";
import { queryClient } from "@/data/query-client";
import { i18n } from "@/i18n/i18next";
import { HostRuntimeStoreProvider } from "@/runtime/host-runtime";
import { connectReconnectingHost } from "@/test/reconnecting-host";
import { ContextWindowDetails } from "./context-window-details";
import { ContextWindowMeter } from "./context-window-meter";

const CONTEXT = { percentage: 40, usedTokens: 80_000, maxTokens: 200_000 };

let root: Root;
let host: HTMLDivElement;

beforeEach(async () => {
  await i18n.changeLanguage("en");
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

function renderDetails(sessionMetrics: AgentMetric[]): void {
  act(() =>
    root.render(
      <QueryClientProvider client={new QueryClient()}>
        <ContextWindowDetails
          serverId="server"
          agentId="agent"
          context={CONTEXT}
          sessionCost="$1.20"
          sessionMetrics={sessionMetrics}
          showTitle
          refreshable={false}
        />
      </QueryClientProvider>,
    ),
  );
}

it("shows what the provider reports about the session", async () => {
  renderDetails([
    { label: "Model", value: "opus" },
    { label: "Requests", value: "12" },
  ]);

  await expect.element(page.getByText("Model")).toBeVisible();
  await expect.element(page.getByText("opus")).toBeVisible();
  await expect.element(page.getByText("Requests")).toBeVisible();
  await expect.element(page.getByText("Session cost $1.20")).toBeVisible();
});

it("leaves the cost to the provider when it reports one", async () => {
  renderDetails([{ label: "Cost", value: "$1.25" }]);

  await expect.element(page.getByText("$1.25")).toBeVisible();
  expect(page.getByText("Session cost $1.20").elements()).toHaveLength(0);
});

type TreeUsage = Awaited<ReturnType<DaemonClient["getAgentTreeUsage"]>>;

const amounts = (inputTokens: number, outputTokens: number, costUsd: number) => ({
  inputTokens,
  outputTokens,
  costUsd,
});

const TREE: TreeUsage = {
  requestId: "tree",
  agentId: "agent",
  total: 233,
  levels: [16, 217],
  withoutUsage: 3,
  groups: [
    {
      provider: "claude",
      agents: 213,
      usage: amounts(1_200_000, 3_400_000, 322.5),
      models: [{ model: "claude-opus-5-6", agents: 36, usage: amounts(6100, 900, 120.25) }],
    },
    {
      provider: "codex",
      agents: 20,
      usage: { inputTokens: null, outputTokens: null, costUsd: null },
      models: [],
    },
  ],
  totals: amounts(1_200_000, 3_400_000, 322.53),
  own: amounts(10, 10, 20.03),
  error: null,
};

async function renderTree(
  serverId: string,
  { answer = TREE, expandable = true, feature = true } = {},
) {
  const daemon = { reads: 0 };
  const connection = await connectReconnectingHost({
    serverId,
    features: { agentTreeUsage: feature },
    answers: {
      getAgentTreeUsage: async () => {
        daemon.reads += 1;
        return answer;
      },
    },
  });
  const show = (key: number) => {
    act(() =>
      root.render(
        <HostRuntimeStoreProvider store={connection.store}>
          <QueryClientProvider client={queryClient}>
            <ContextWindowDetails
              key={key}
              serverId={serverId}
              agentId="agent"
              context={CONTEXT}
              sessionCost={null}
              sessionMetrics={[]}
              showTitle
              refreshable={expandable}
            />
          </QueryClientProvider>
        </HostRuntimeStoreProvider>,
      ),
    );
  };
  show(1);
  return { daemon, reopen: () => show(2) };
}

const toggle = () => page.getByRole("button", { name: /Subagents/ });

it("shows the agents below in three rows, opens to providers and each provider to its models", async () => {
  const { reopen } = await renderTree("tree-open");

  await expect.element(page.getByText("16 direct · 233 total")).toBeVisible();
  await expect.element(page.getByText("1.2M ↑ · 3.4M ↓")).toBeVisible();
  await expect.element(page.getByText("$322.53")).toBeVisible();
  await expect.element(toggle()).toHaveAttribute("aria-expanded", "false");
  expect(page.getByRole("button", { name: /claude/ }).elements()).toHaveLength(0);

  await toggle().click();

  await expect.element(toggle()).toHaveAttribute("aria-expanded", "true");
  const claude = page.getByRole("button", { name: /claude/ });
  await expect.element(claude).toHaveAttribute("aria-expanded", "false");
  expect(page.getByText("claude-opus-5-6").elements()).toHaveLength(0);
  // A provider without models has nothing to open.
  await expect.element(page.getByRole("button", { name: /codex/ })).toBeDisabled();
  await claude.click();
  await expect.element(claude).toHaveAttribute("aria-expanded", "true");
  await expect.element(page.getByText("claude-opus-5-6")).toBeVisible();
  await expect.element(page.getByText("6.1K ↑ · 900 ↓")).toBeVisible();
  // A provider without figures reads as unknown, not as nothing spent.
  await expect.element(page.getByText("—", { exact: true }).first()).toBeVisible();
  expect(page.getByText("$0.00").elements()).toHaveLength(0);
  await expect.element(page.getByText("3 without usage data")).toBeVisible();
  await expect.element(page.getByText("$342.56")).toBeVisible();

  // Both choices outlast the popover.
  reopen();
  await expect.element(toggle()).toHaveAttribute("aria-expanded", "true");
  await expect.element(claude).toHaveAttribute("aria-expanded", "true");
  await claude.click();
  expect(page.getByText("claude-opus-5-6").elements()).toHaveLength(0);

  (toggle().element() as HTMLElement).focus();
  await userEvent.keyboard("{Enter}");
  await expect.element(toggle()).toHaveAttribute("aria-expanded", "false");
  await userEvent.keyboard(" ");
  await expect.element(toggle()).toHaveAttribute("aria-expanded", "true");
  await toggle().click();
});

it("shows the models at once where there is only one provider", async () => {
  await renderTree("tree-one-provider", { answer: { ...TREE, groups: [TREE.groups[0]] } });

  await toggle().click();

  await expect.element(page.getByText("claude-opus-5-6")).toBeVisible();
  expect(page.getByRole("button", { name: /claude/ }).elements()).toHaveLength(0);
  await toggle().click();
});

it("shows the summary alone where nothing can be pressed", async () => {
  await renderTree("tree-still", { expandable: false });

  await expect.element(page.getByText("16 direct · 233 total")).toBeVisible();
  expect(toggle().elements()).toHaveLength(0);
  expect(host.querySelector('[data-icon^="Chevron"]')).toBeNull();
});

it("is absent without agents below", async () => {
  const { daemon } = await renderTree("tree-none", {
    answer: { ...TREE, total: 0, levels: [], groups: [] },
  });

  await vi.waitFor(() => expect(daemon.reads).toBe(1));
  await vi.waitFor(() => expect(queryClient.isFetching()).toBe(0));
  expect(page.getByText("Subagents").elements()).toHaveLength(0);
});

it("asks nothing of a host without the feature", async () => {
  const { daemon } = await renderTree("tree-old-host", { feature: false });

  await vi.waitFor(() => expect(queryClient.isFetching()).toBe(0));
  expect(daemon.reads).toBe(0);
  expect(page.getByText("Subagents").elements()).toHaveLength(0);
});

const METRICS: AgentMetric[] = [
  { label: "Tokens", value: "6.1K ↑ · 208.9K ↓" },
  { label: "Cache (last turn)", value: "99%" },
  { label: "Cost", value: "$19.78" },
];
const BOTTOM_OF_WINDOW = { position: "fixed", bottom: 8, left: 500 } as const;

it("keeps the card inside a low window and scrolls it when the agents below are opened", async () => {
  await page.viewport(1000, 360);
  onTestFinished(() => page.viewport(1280, 800));
  const models = Array.from({ length: 10 }, (_, index) => ({
    model: `model-${index}`,
    agents: 1,
    usage: amounts(10, 10, 1),
  }));
  const connection = await connectReconnectingHost({
    serverId: "tree-low",
    features: { agentTreeUsage: true },
    answers: {
      getAgentTreeUsage: async () => ({
        ...TREE,
        groups: [{ provider: "claude", agents: 10, usage: amounts(100, 100, 10), models }],
      }),
    },
  });
  const scopes = createActionScopeStore();
  act(() =>
    root.render(
      <HostRuntimeStoreProvider store={connection.store}>
        <QueryClientProvider client={queryClient}>
          <ActionRegistryProvider actions={createActionRegistry({ scopes })} scopes={scopes}>
            <div style={BOTTOM_OF_WINDOW}>
              <ContextWindowMeter
                serverId="tree-low"
                agentId="agent"
                maxTokens={200_000}
                usedTokens={80_000}
                sessionMetrics={METRICS}
              />
            </div>
          </ActionRegistryProvider>
        </QueryClientProvider>
      </HostRuntimeStoreProvider>,
    ),
  );
  const meter = page.getByTestId("context-window-meter");
  await meter.hover();
  await expect.element(page.getByText("16 direct · 233 total")).toBeVisible();

  await toggle().click();
  await expect.element(page.getByTestId("agent-tree-usage-details")).toBeInTheDocument();

  const card = page.getByTestId("context-window-details").element();
  const scroller = [...card.querySelectorAll("div")].find(
    (element) => getComputedStyle(element).overflowY === "auto",
  )!;
  await vi.waitFor(() => expect(scroller.scrollHeight).toBeGreaterThan(scroller.clientHeight));
  expect(card.getBoundingClientRect().top).toBeGreaterThanOrEqual(8);
  expect(card.getBoundingClientRect().bottom).toBeLessThanOrEqual(
    meter.element().getBoundingClientRect().top,
  );
  // The pointer is still on the card, so it stays.
  await new Promise((resolve) => setTimeout(resolve, 300));
  await expect.element(toggle()).toHaveAttribute("aria-expanded", "true");
  await toggle().click();
});
