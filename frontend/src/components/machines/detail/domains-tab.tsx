"use client";

import * as React from "react";
import Link from "next/link";
import type { ColumnDef } from "@tanstack/react-table";
import { toast } from "sonner";
import { MoreHorizontal, RotateCw, ScanSearch, Unlink } from "lucide-react";
import { api, type Domain } from "@/lib/api";
import { loadNginxInventory } from "@/components/machines/nginx/nginx-api";
import { DomainApplyBadge, DomainHealthCell } from "@/components/domains/domain-status";
import { extractJobIds } from "@/components/domains/domain-utils";
import { UnlinkDomainsDialog } from "@/components/domains/unlink-domains-dialog";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { DataTable, DataTableColumnHeader } from "@/components/ui/data-table";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { EmptyState, Spinner, errorMessage, trackJob, useConfirm, usePolling } from "@/components/app";

interface Orphan {
  fqdn: string;
  paths: string[];
}

interface UnlinkRequest {
  domains: Domain[];
  clear?: () => void;
}

export function DomainsTab({ machineId, machineName, active }: { machineId: string; machineName: string; active: boolean }) {
  const confirm = useConfirm();
  const q = usePolling(() => api.listDomains(), active ? 15000 : 0);
  const domains = React.useMemo(() => (q.data ?? []).filter((d) => d.assigned_machine_id === machineId), [q.data, machineId]);
  const refresh = q.refresh;

  const [unlink, setUnlink] = React.useState<UnlinkRequest | null>(null);

  const reapply = React.useCallback(
    async (d: Domain) => {
      try {
        const res = await api.applyDomain(d.id);
        for (const id of extractJobIds(res)) {
          trackJob(id, { title: `Re-apply ${d.fqdn}`, description: machineName, onDone: () => void refresh() });
        }
        void refresh();
      } catch (e) {
        toast.error("Couldn't re-apply", { description: errorMessage(e) });
      }
    },
    [machineName, refresh]
  );

  const columns: ColumnDef<Domain>[] = React.useMemo(
    () => [
      {
        accessorKey: "fqdn",
        header: ({ column }) => <DataTableColumnHeader column={column} title="Domain" />,
        cell: ({ row }) => (
          <Link href={`/domains?q=${encodeURIComponent(row.original.fqdn)}`} className="font-data hover:underline">
            {row.original.fqdn}
          </Link>
        ),
      },
      {
        accessorKey: "config_name",
        header: ({ column }) => <DataTableColumnHeader column={column} title="Nginx config" />,
        cell: ({ row }) => <span className="text-muted-foreground">{row.original.config_name || "—"}</span>,
      },
      {
        id: "health",
        header: "Health",
        enableSorting: false,
        cell: ({ row }) => <DomainHealthCell domain={row.original} />,
      },
      {
        id: "apply",
        header: "Apply",
        enableSorting: false,
        cell: ({ row }) => <DomainApplyBadge domain={row.original} />,
      },
      {
        id: "actions",
        header: "",
        enableSorting: false,
        enableHiding: false,
        cell: ({ row }) => {
          const d = row.original;
          return (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="ghost" size="icon" className="size-8" aria-label={`Actions for ${d.fqdn}`}>
                  <MoreHorizontal className="size-4" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem disabled={!d.config_id} onSelect={() => void reapply(d)}>
                  <RotateCw className="size-4" />
                  Re-apply
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => setUnlink({ domains: [d] })}>
                  <Unlink className="size-4" />
                  Unlink…
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          );
        },
      },
    ],
    [reapply]
  );

  /* ---------- server scan ---------- */
  const [scanning, setScanning] = React.useState(false);
  const [orphans, setOrphans] = React.useState<Orphan[] | null>(null);
  const [picked, setPicked] = React.useState<Set<string>>(() => new Set());
  const mounted = React.useRef(true);
  React.useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const scan = React.useCallback(async () => {
    setScanning(true);
    try {
      const inv = await loadNginxInventory(machineId);
      const byFqdn = new Map<string, string[]>();
      for (const f of inv.files) {
        if ((f.category !== "configuratix_domain" && f.category !== "configuratix_stream") || !f.domain_fqdn || f.domain_id) continue;
        byFqdn.set(f.domain_fqdn, [...(byFqdn.get(f.domain_fqdn) ?? []), f.path]);
      }
      if (!mounted.current) return;
      setOrphans([...byFqdn].map(([fqdn, paths]) => ({ fqdn, paths })));
      setPicked(new Set());
    } catch (e) {
      toast.error("Scan failed", { description: errorMessage(e) });
    } finally {
      if (mounted.current) setScanning(false);
    }
  }, [machineId]);

  const togglePick = (fqdn: string, on: boolean) =>
    setPicked((s) => {
      const next = new Set(s);
      if (on) next.add(fqdn);
      else next.delete(fqdn);
      return next;
    });

  const removeSelected = async () => {
    const fqdns = [...picked];
    const n = fqdns.length;
    await confirm({
      title: `Remove ${n} leftover domain config${n === 1 ? "" : "s"} from ${machineName}?`,
      description:
        "Their nginx site files and passthrough markers are deleted in one transaction; nginx is tested and reloaded, and everything rolls back on failure.",
      destructive: true,
      confirmText: "Remove",
      onConfirm: async () => {
        const res = await api.purgeMachineDomainFiles(machineId, fqdns);
        for (const id of extractJobIds(res)) {
          trackJob(id, { title: "Remove leftover domain configs", description: machineName, onDone: () => void scan() });
        }
        setPicked(new Set());
      },
    });
  };

  const linkedCount = domains.length;

  return (
    <div className="space-y-6">
      <section className="space-y-3">
        <div className="flex items-baseline justify-between">
          <h2 className="text-sm font-medium">Linked domains</h2>
          <span className="text-xs text-muted-foreground">{linkedCount}</span>
        </div>
        <DataTable
          columns={columns}
          data={domains}
          getRowId={(d) => d.id}
          enableRowSelection
          searchKeys={["fqdn", "config_name"]}
          searchPlaceholder="Search domains…"
          loading={q.loading && !q.data}
          persistKey={false}
          bulkActions={(selected, clear) => (
            <Button
              variant="destructive"
              size="sm"
              onClick={() => setUnlink({ domains: selected, clear })}
            >
              <Unlink className="size-4" />
              Unlink…
            </Button>
          )}
          emptyState={
            <EmptyState
              icon={Unlink}
              title="No domains linked"
              description="Link domains from the Domains page."
            />
          }
        />
      </section>

      <section className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-sm font-medium">On the server, not linked</h2>
          </div>
          <div className="flex items-center gap-2">
            {orphans && picked.size > 0 && (
              <Button variant="destructive" size="sm" onClick={() => void removeSelected()}>
                Remove {picked.size} from server
              </Button>
            )}
            <Button variant="outline" size="sm" onClick={() => void scan()} disabled={scanning}>
              {scanning ? <Spinner /> : <ScanSearch className="size-4" />}
              Scan server
            </Button>
          </div>
        </div>

        {orphans === null ? (
          <p className="text-sm text-muted-foreground">
            Scan to find nginx configs or passthrough markers for domains that aren&apos;t linked to this machine anymore. Leftover
            passthrough markers can cause &quot;mixed PROXY protocol&quot; errors when linking new domains.
          </p>
        ) : orphans.length === 0 ? (
          <p className="text-sm text-muted-foreground">No leftover domain configs found.</p>
        ) : (
          <ul className="divide-y divide-border rounded-lg border border-border">
            {orphans.map((o) => (
              <li key={o.fqdn} className="flex items-start gap-3 p-3">
                <Checkbox
                  className="mt-1"
                  aria-label={`Select ${o.fqdn}`}
                  checked={picked.has(o.fqdn)}
                  onCheckedChange={(v) => togglePick(o.fqdn, v === true)}
                />
                <div className="min-w-0 space-y-1">
                  <div className="font-data text-sm">{o.fqdn}</div>
                  {o.paths.map((p) => (
                    <div key={p} className="font-data text-xs text-muted-foreground break-all">
                      {p}
                    </div>
                  ))}
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>

      <UnlinkDomainsDialog
        open={unlink !== null}
        onOpenChange={(open) => {
          if (!open) setUnlink(null);
        }}
        domains={unlink?.domains ?? []}
        onDone={() => {
          unlink?.clear?.();
          void refresh();
        }}
      />
    </div>
  );
}
