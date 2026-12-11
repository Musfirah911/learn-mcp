import { createRoot } from "react-dom/client";
import { useStockroomApp } from "../shared/useStockroomApp.ts";

// Placeholder: the real widget replaces this in a later prompt of WIDGETS-PLAN.md.
function OrderForm() {
  const { isConnected, error } = useStockroomApp(() => {});
  if (error) return <p>Could not connect: {error.message}</p>;
  return <p>OrderForm {isConnected ? "connected" : "connecting…"}</p>;
}

createRoot(document.getElementById("root")!).render(<OrderForm />);
