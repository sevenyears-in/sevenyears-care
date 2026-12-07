import { redirect } from "next/navigation";

// The technician of each store is now set on Settings → Stores (one place for everything about a store).
export default function ServiceSetupPage() {
  redirect("/staff/admin/stores");
}
