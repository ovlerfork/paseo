import type { AgentTreeUsagePayload } from "@getpaseo/client/internal/daemon-client";
import type { AgentUsageAmounts } from "@getpaseo/protocol/messages";
import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import ChevronDown from "lucide-react-native/icons/chevron-down";
import ChevronRight from "lucide-react-native/icons/chevron-right";
import { create } from "zustand";
import { useProviderIcon } from "@/components/provider-icons";
import { PressHighlight } from "@/components/ui/press-highlight";
import { useProvidersSnapshot } from "@/hooks/use-providers-snapshot";
import { useSessionStore } from "@/stores/session-store";
import type { Theme } from "@/styles/theme";
import { resolveProviderLabel } from "@/utils/provider-definitions";
import {
  UNKNOWN_AMOUNT,
  formatTreeCost,
  formatTreeTokens,
  totalWithSession,
} from "./agent-tree-usage.utils";
import { useAgentTreeUsage } from "./use-agent-tree-usage";

/**
 * What is open: the block, and in it the providers whose models show. One choice for every
 * session, kept while the app runs.
 */
const useOpenStore = create<{
  block: boolean;
  providers: Record<string, boolean>;
  toggleBlock: () => void;
  toggleProvider: (provider: string) => void;
}>((set) => ({
  block: false,
  providers: {},
  toggleBlock: () => set((state) => ({ block: !state.block })),
  toggleProvider: (provider) =>
    set((state) => ({
      providers: { ...state.providers, [provider]: !state.providers[provider] },
    })),
}));

const ThemedChevronDown = withUnistyles(ChevronDown);
const ThemedChevronRight = withUnistyles(ChevronRight);
const mutedColorMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const CHEVRON_SIZE = 12;
const PROVIDER_ICON_SIZE = 12;

/**
 * The agents below the session, for its context window details: how many there are, their tokens
 * and their cost, opening to the split by provider, and each provider to its models.
 * Nothing for a session with no agents below it.
 */
export function AgentTreeUsageBlock({
  serverId,
  agentId,
  expandable,
}: {
  serverId: string;
  agentId: string;
  /** A surface that cannot be pressed shows the summary alone, without the arrow. */
  expandable: boolean;
}) {
  const { t } = useTranslation();
  const { usage, expected, failed } = useAgentTreeUsage(serverId, agentId);
  const chosenOpen = useOpenStore((state) => state.block);
  const toggle = useOpenStore((state) => state.toggleBlock);
  if (usage ? usage.total === 0 : !expected) return null;

  const canOpen = expandable && usage !== undefined;
  const open = canOpen && chosenOpen;
  const pending = failed ? UNKNOWN_AMOUNT : "…";
  const summary = (
    <>
      <SummaryRow
        label={t("contextWindow.tree.title")}
        value={
          usage
            ? t("contextWindow.tree.counts", {
                direct: usage.levels[0] ?? 0,
                total: usage.total,
              })
            : pending
        }
      >
        {expandable ? <Chevron open={open} /> : null}
      </SummaryRow>
      <SummaryRow
        label={t("contextWindow.tree.tokens")}
        value={usage ? formatTreeTokens(usage.totals) : pending}
      />
      <SummaryRow
        label={t("contextWindow.tree.cost")}
        value={usage ? formatTreeCost(usage.totals.costUsd) : pending}
      />
    </>
  );

  return (
    <>
      <View style={styles.divider} />
      <View style={styles.block} testID="agent-tree-usage">
        {expandable ? (
          <PressHighlight
            style={styles.rows}
            highlightStyle={styles.pressed}
            accessibilityRole="button"
            aria-expanded={open}
            disabled={!canOpen}
            onPress={toggle}
            testID="agent-tree-usage-toggle"
          >
            {summary}
          </PressHighlight>
        ) : (
          <View style={styles.rows}>{summary}</View>
        )}
        {open && usage ? <Details serverId={serverId} agentId={agentId} usage={usage} /> : null}
      </View>
    </>
  );
}

function Chevron({ open }: { open: boolean }) {
  const Icon = open ? ThemedChevronDown : ThemedChevronRight;
  return <Icon size={CHEVRON_SIZE} uniProps={mutedColorMapping} />;
}

function SummaryRow({
  label,
  value,
  children,
}: {
  label: string;
  value: string;
  children?: React.ReactNode;
}) {
  return (
    <View style={styles.summaryRow}>
      <Text style={styles.label} numberOfLines={1}>
        {label}
      </Text>
      {children}
      <Text style={styles.value} numberOfLines={1}>
        {value}
      </Text>
    </View>
  );
}

function Details({
  serverId,
  agentId,
  usage,
}: {
  serverId: string;
  agentId: string;
  usage: AgentTreeUsagePayload;
}) {
  const { t } = useTranslation();
  const cwd = useSessionStore((state) => state.sessions[serverId]?.agents.get(agentId)?.cwd);
  const { entries } = useProvidersSnapshot(serverId, { cwd });
  const total = totalWithSession(usage);
  // With one provider there is nothing to choose between, so its models show at once.
  const single = usage.groups.length === 1 && usage.groups[0].models.length > 0;
  return (
    <View style={styles.details} testID="agent-tree-usage-details">
      {usage.groups.map((group) => {
        const entry = entries?.find((candidate) => candidate.provider === group.provider);
        const models = group.models.map((model) => (
          <ModelRow
            key={model.model}
            name={
              entry?.models?.find(
                (candidate) =>
                  candidate.id === model.model || candidate.aliases?.includes(model.model),
              )?.label ?? model.model
            }
            agents={model.agents}
            usage={model.usage}
            nested={!single}
          />
        ));
        return single ? (
          <View key={group.provider} style={styles.group}>
            {models}
          </View>
        ) : (
          <Provider
            key={group.provider}
            serverId={serverId}
            provider={group.provider}
            name={resolveProviderLabel(group.provider, entries)}
            agents={group.agents}
            usage={group.usage}
          >
            {models}
          </Provider>
        );
      })}
      {usage.withoutUsage > 0 ? (
        <Text style={styles.note}>
          {t("contextWindow.tree.withoutUsage", { count: usage.withoutUsage })}
        </Text>
      ) : null}
      {total !== null ? (
        <SummaryRow
          label={t("contextWindow.tree.totalWithSession")}
          value={formatTreeCost(total)}
        />
      ) : null}
    </View>
  );
}

/** A provider's row, which opens to the rows of its models. */
function Provider({
  serverId,
  provider,
  name,
  agents,
  usage,
  children,
}: {
  serverId: string;
  provider: string;
  name: string;
  agents: number;
  usage: AgentUsageAmounts;
  /** The model rows; a provider without any cannot be opened. */
  children: React.ReactNode[];
}) {
  const chosenOpen = useOpenStore((state) => state.providers[provider] === true);
  const toggleProvider = useOpenStore((state) => state.toggleProvider);
  const toggle = useCallback(() => toggleProvider(provider), [provider, toggleProvider]);
  const canOpen = children.length > 0;
  const open = canOpen && chosenOpen;
  return (
    <View style={styles.group}>
      <PressHighlight
        style={styles.row}
        highlightStyle={styles.pressed}
        accessibilityRole="button"
        aria-expanded={open}
        disabled={!canOpen}
        onPress={toggle}
      >
        <View style={styles.rowHead}>
          <ThemedProviderIcon
            serverId={serverId}
            provider={provider}
            uniProps={mutedColorMapping}
          />
          <NameAndAgents name={name} agents={agents} />
          <Text style={styles.cost}>{formatTreeCost(usage.costUsd)}</Text>
        </View>
        <View style={[styles.rowHead, styles.indented]}>
          <Text style={styles.tokens}>{formatTreeTokens(usage)}</Text>
          {canOpen ? (
            <View style={styles.arrow}>
              <Chevron open={open} />
            </View>
          ) : null}
        </View>
      </PressHighlight>
      {open ? children : null}
    </View>
  );
}

/** One model: under its provider's row, or on its own where there is only one provider. */
function ModelRow({
  name,
  agents,
  usage,
  nested,
}: {
  name: string;
  agents: number;
  usage: AgentUsageAmounts;
  nested: boolean;
}) {
  return (
    <View style={[styles.row, nested && styles.indented]}>
      <View style={styles.rowHead}>
        <NameAndAgents name={name} agents={agents} muted />
        <Text style={styles.cost}>{formatTreeCost(usage.costUsd)}</Text>
      </View>
      <Text style={styles.note}>{formatTreeTokens(usage)}</Text>
    </View>
  );
}

function NameAndAgents({
  name,
  agents,
  muted = false,
}: {
  name: string;
  agents: number;
  muted?: boolean;
}) {
  return (
    <View style={styles.name}>
      <Text style={muted ? styles.modelName : styles.providerName} numberOfLines={1}>
        {name}
      </Text>
      <Text style={styles.agents}>{agents}</Text>
    </View>
  );
}

function ProviderIconBase({
  serverId,
  provider,
  color = "",
}: {
  serverId: string;
  provider: string;
  color?: string;
}) {
  const Icon = useProviderIcon(provider, serverId);
  return <Icon size={PROVIDER_ICON_SIZE} color={color} />;
}

const ThemedProviderIcon = withUnistyles(ProviderIconBase);

const styles = StyleSheet.create((theme) => {
  const text = { fontSize: theme.fontSize.sm, lineHeight: theme.fontSize.sm * 1.4 };
  const muted = { ...text, color: theme.colors.foregroundMuted };
  const number = {
    ...text,
    color: theme.colors.foreground,
    textAlign: "right" as const,
    fontVariant: ["tabular-nums" as const],
  };
  return {
    divider: { height: 1, backgroundColor: theme.colors.border },
    block: { gap: theme.spacing[2] },
    rows: { gap: theme.spacing[1.5], borderRadius: theme.borderRadius.md },
    pressed: { backgroundColor: theme.colors.surface2 },
    summaryRow: { flexDirection: "row", alignItems: "center", gap: theme.spacing[1] },
    label: { ...muted, flexShrink: 1 },
    value: { ...number, flex: 1, marginLeft: theme.spacing[4] },
    details: { gap: theme.spacing[2] },
    note: muted,
    group: { gap: theme.spacing[2] },
    // A provider and a model read the same way: name and agents, cost, the tokens underneath.
    row: { borderRadius: theme.borderRadius.md },
    rowHead: { flexDirection: "row", alignItems: "center", gap: theme.spacing[1] },
    indented: { paddingLeft: PROVIDER_ICON_SIZE + theme.spacing[1] },
    name: { flex: 1, flexDirection: "row", alignItems: "center", gap: theme.spacing[1] },
    providerName: { ...text, flexShrink: 1, color: theme.colors.foreground },
    modelName: { ...muted, flexShrink: 1 },
    agents: { ...muted, fontVariant: ["tabular-nums"] },
    cost: number,
    tokens: { ...muted, flex: 1 },
    // The chevron's strokes stop short of its box; this brings them to the edge of the numbers.
    arrow: { marginRight: -theme.spacing[1] },
  };
});
