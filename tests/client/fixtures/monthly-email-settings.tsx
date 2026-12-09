import { createRoot } from "react-dom/client";
import { PersonalSettings } from "../../../components/personal-settings";
import { useDashboardController } from "../../../components/use-dashboard-controller";
import type { BootstrapMetadata } from "../../../lib/shared/types";
import "../../../app/globals.css";

const initial: BootstrapMetadata = {
  user: { id: "a", name: "A", email: "long-monthly-notification-recipient@example.test", imageUrl: null, monthlyEmailEnabled: false },
  workspaces: [{ id: "workspace", name: "家計", type: "PERSONAL", ownerUserId: "a", memberCount: 1 }],
  selected: {
    workspace: { id: "workspace", name: "家計", type: "PERSONAL", ownerUserId: "a", memberCount: 1 },
    members: [{ id: "a", name: "A", email: "long-monthly-notification-recipient@example.test", imageUrl: null, weight: 1, role: "OWNER" }],
    categories: [], rules: [],
  }, pendingInvitations: [],
};

function Harness() {
  const controller = useDashboardController(initial, "settings");
  return <main style={{ padding: 12, maxWidth: 1200, margin: "auto" }}>
    <PersonalSettings key={controller.data.user.id} user={controller.data.user} run={controller.run} />
    <output aria-label="保存済み通知設定">{controller.data.user.monthlyEmailEnabled ? "ON" : "OFF"}</output>
    <output aria-label="参加者名">{controller.data.selected?.members[0].name}</output>
  </main>;
}

createRoot(document.getElementById("root")!).render(<Harness />);
