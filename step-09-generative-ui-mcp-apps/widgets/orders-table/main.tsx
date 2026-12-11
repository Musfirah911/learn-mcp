import { createRoot } from "react-dom/client";
import { useStockroomApp } from "../shared/useStockroomApp.ts";

// Placeholder: the real widget replaces this in a later prompt of WIDGETS-PLAN.md.
function OrdersTable() {
  const { isConnected, error } = useStockroomApp(() => {});
  if (error) return <p>Could not connect: {error.message}</p>;
  return <p>OrdersTable {isConnected ? "connected" : "connecting…"}</p>;
}

createRoot(document.getElementById("root")!).render(<OrdersTable />);
