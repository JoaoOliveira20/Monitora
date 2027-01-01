import * as React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { BrowserRouter, Navigate, Route, Routes } from "react-router-dom";
import { Toaster } from "sonner";
import { LoginGate } from "@/components/auth/LoginGate";
import { Skeleton } from "@/components/ui/skeleton";
import { TooltipProvider } from "@/components/ui/tooltip";
import { AuthProvider, useAuth } from "@/hooks/useAuth";
import { RealtimeEventsProvider } from "@/hooks/useRealtimeEvents";
import { AppShell } from "@/layouts/AppShell";

const DashboardPage = React.lazy(() =>
  import("@/pages/DashboardPage").then((m) => ({ default: m.DashboardPage }))
);
const ServicesPage = React.lazy(() =>
  import("@/pages/ServicesPage").then((m) => ({ default: m.ServicesPage }))
);
const ServiceDetailPage = React.lazy(() =>
  import("@/pages/ServiceDetailPage").then((m) => ({
    default: m.ServiceDetailPage,
  }))
);
const IncidentsPage = React.lazy(() =>
  import("@/pages/IncidentsPage").then((m) => ({ default: m.IncidentsPage }))
);
const HistoryPage = React.lazy(() =>
  import("@/pages/HistoryPage").then((m) => ({ default: m.HistoryPage }))
);
const IntegrationsPage = React.lazy(() =>
  import("@/pages/IntegrationsPage").then((m) => ({
    default: m.IntegrationsPage,
  }))
);
const LogsPage = React.lazy(() =>
  import("@/pages/LogsPage").then((m) => ({ default: m.LogsPage }))
);
const HealthPage = React.lazy(() =>
  import("@/pages/HealthPage").then((m) => ({ default: m.HealthPage }))
);
const SettingsPage = React.lazy(() =>
  import("@/pages/SettingsPage").then((m) => ({ default: m.SettingsPage }))
);

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 10_000,
      retry: 1,
      refetchOnWindowFocus: false,
    },
  },
});

function RouteFallback() {
  return (
    <div className="space-y-4">
      <Skeleton className="h-16 w-full" />
      <Skeleton className="h-64 w-full" />
    </div>
  );
}

function AuthenticatedApp() {
  const { status } = useAuth();

  if (status === "loading") {
    return (
      <div className="flex min-h-screen items-center justify-center">
        <div className="flex items-center gap-2.5 rounded-md border border-slate-400/15 bg-[#0f1623] px-4 py-2.5 text-xs text-[#9fb0c8]">
          <Loader2 className="h-4 w-4 animate-spin text-emerald-400" />
          Verificando sessão administrativa...
        </div>
      </div>
    );
  }

  if (status !== "authenticated") {
    return <LoginGate />;
  }

  return (
    <RealtimeEventsProvider enabled>
      <BrowserRouter basename="/panel">
        <React.Suspense fallback={<RouteFallback />}>
          <Routes>
            <Route element={<AppShell />}>
              <Route index element={<DashboardPage />} />
              <Route path="services" element={<ServicesPage />} />
              <Route path="services/:id" element={<ServiceDetailPage />} />
              <Route path="incidents" element={<IncidentsPage />} />
              <Route path="history" element={<HistoryPage />} />
              <Route path="integrations" element={<IntegrationsPage />} />
              <Route path="logs" element={<LogsPage />} />
              <Route path="health" element={<HealthPage />} />
              <Route path="settings" element={<SettingsPage />} />
              <Route path="*" element={<Navigate to="/" replace />} />
            </Route>
          </Routes>
        </React.Suspense>
      </BrowserRouter>
    </RealtimeEventsProvider>
  );
}

export function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider delayDuration={200}>
        <AuthProvider>
          <AuthenticatedApp />
        </AuthProvider>
        <Toaster
          theme="dark"
          position="bottom-right"
          richColors
          toastOptions={{
            classNames: {
              toast:
                "!bg-[#0f1623] !border !border-slate-400/20 !text-[#e6edf7] !text-xs",
            },
          }}
        />
      </TooltipProvider>
    </QueryClientProvider>
  );
}

export default App;
