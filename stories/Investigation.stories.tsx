import { MAX_PARTICIPANT_LENGTH, MAX_QUERY_LENGTH } from "@agent-bus/viewer-contract/limits";
import type { Meta, StoryObj } from "@storybook/react-vite";
import { type ComponentProps, useState } from "react";
import { expect, fn, userEvent, waitFor, within } from "storybook/test";
import { DEFAULT_HISTORY_LIMIT } from "../plugins/web/app/viewer/src/browser/defaults";
import { InvestigationControls } from "../plugins/web/app/viewer/src/browser/features/investigation/InvestigationControls";
import { enterValue } from "./enter-value";

function Controlled({ criteria: initial, onApply }: ComponentProps<typeof InvestigationControls>) {
  const [criteria, setCriteria] = useState(initial);
  return (
    <InvestigationControls
      criteria={criteria}
      onApply={(input, action) => {
        onApply(input, action);
        setCriteria(input);
      }}
    />
  );
}
const meta = {
  title: "Viewer/Investigation",
  component: InvestigationControls,
  args: { criteria: { limit: DEFAULT_HISTORY_LIMIT }, onApply: fn() },
  render: (args) => <Controlled {...args} />,
  decorators: [
    (Story) => (
      <main style={{ width: 225, background: "var(--canvas)" }}>
        <Story />
      </main>
    ),
  ],
} satisfies Meta<typeof InvestigationControls>;
export default meta;
type Story = StoryObj<typeof meta>;

export const ExactSearchAndClear: Story = {
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement);
    const query = canvas.getByRole("textbox", { name: "Search messages" });
    const participant = canvas.getByRole("textbox", { name: "Exact participant/address" });
    await expect(query).toHaveAttribute("maxlength", String(MAX_QUERY_LENGTH));
    await expect(participant).toHaveAttribute("maxlength", String(MAX_PARTICIPANT_LENGTH));
    await expect(canvas.getByRole("button", { name: "Clear search" })).toBeDisabled();
    await userEvent.click(query);
    enterValue(query, "Deploy Adapter");
    await waitFor(() => expect(canvas.getByRole("button", { name: "Clear search" })).toBeEnabled());
    await userEvent.tab();
    await expect(participant).toHaveFocus();
    enterValue(participant, " #Case Sensitive ");
    await expect(participant).toHaveValue(" #Case Sensitive ");
    await userEvent.keyboard("{Enter}");
    await expect(args.onApply).toHaveBeenCalledWith(
      { limit: DEFAULT_HISTORY_LIMIT, query: "Deploy Adapter", participant: " #Case Sensitive " },
      "apply"
    );
    await userEvent.tab();
    await expect(canvas.getByRole("button", { name: "Apply search" })).toHaveFocus();
    await userEvent.tab();
    const clear = canvas.getByRole("button", { name: "Clear search" });
    await expect(clear).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await expect(args.onApply).toHaveBeenCalledTimes(2);
    await expect(args.onApply).toHaveBeenLastCalledWith({ limit: DEFAULT_HISTORY_LIMIT }, "clear");
    await expect(query).toHaveValue("");
    await expect(participant).toHaveValue("");
    await expect(clear).toBeDisabled();
    await expect(query).toHaveFocus();
  },
};
export const ClearAppliedParticipant: Story = {
  args: { criteria: { limit: 50, participant: "#Ops" } },
  play: async ({ canvasElement, args }) => {
    const canvas = within(canvasElement);
    const participant = canvas.getByRole("textbox", { name: "Exact participant/address" });
    await userEvent.click(participant);
    enterValue(participant, "");
    // Empty drafts still have an applied filter to clear.
    await userEvent.tab();
    await userEvent.tab();
    const clear = canvas.getByRole("button", { name: "Clear search" });
    await expect(clear).toHaveFocus();
    await userEvent.keyboard(" ");
    await expect(args.onApply).toHaveBeenCalledTimes(1);
    await expect(args.onApply).toHaveBeenCalledWith({ limit: DEFAULT_HISTORY_LIMIT }, "clear");
    await expect(clear).toBeDisabled();
    await expect(canvas.getByRole("textbox", { name: "Search messages" })).toHaveFocus();
  },
};
export const DarkNarrow: Story = {
  globals: { theme: "dark", viewport: { value: "narrow", isRotated: false } },
  args: { criteria: { limit: DEFAULT_HISTORY_LIMIT, query: "Incident", participant: "#Ops" } },
  play: async ({ canvasElement }) => {
    const canvas = within(canvasElement);
    await expect(document.documentElement.dataset.theme).toBe("dark");
    await expect(window.innerWidth).toBe(320);
    await expect(canvas.getByRole("textbox", { name: "Exact participant/address" })).toHaveValue(
      "#Ops"
    );
    await expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth);
  },
};
