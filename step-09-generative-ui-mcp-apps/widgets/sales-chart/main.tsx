import { createRoot } from "react-dom/client";
import { useStockroomApp } from "../shared/useStockroomApp.ts";

// Placeholder: the real widget replaces this in a later prompt of WIDGETS-PLAN.md.
function SalesChart() {
  const { isConnected, error } = useStockroomApp(() => {});
  if (error) return <p>Could not connect: {error.message}</p>;
  return <p>SalesChart {isConnected ? "connected" : "connecting…"}</p>;
}

createRoot(document.getElementById("root")!).render(<SalesChart />);
