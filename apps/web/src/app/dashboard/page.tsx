import type { Metadata } from "next";
import { DashboardClient } from "../../components/DashboardClient";

export const metadata: Metadata = {
  title: "Dashboard",
  description:
    "View saved recordings, search transcripts with FTS5, ask grounded questions across meetings, and start a new capture.",
};

export default function DashboardPage() {
  return <DashboardClient />;
}
