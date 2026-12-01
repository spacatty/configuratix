"use client";

import * as React from "react";
import { toast } from "sonner";

import { api, type Domain, type UnlinkMode } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Spinner, errorMessage, invalidatePickerCache, trackJob } from "@/components/app";

import { extractJobIds } from "./domain-utils";

const MAX_LISTED = 50;

export interface UnlinkDomainsDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  domains: Pick<Domain, "id" | "fqdn" | "assigned_machine_id" | "machine_name">[];
  /** Called after a successful unlink (refresh lists, clear selection). */
  onDone?: () => void;
}

export function UnlinkDomainsDialog({ open, onOpenChange, domains, onDone }: UnlinkDomainsDialogProps) {
  const [forget, setForget] = React.useState(false);
  const [busy, setBusy] = React.useState(false);

  React.useEffect(() => {
    if (open) setForget(false);
  }, [open]);

  const n = domains.length;
  const linked = domains.filter((d) => d.assigned_machine_id).length;
  const mode: UnlinkMode = forget ? "forget" : "remove";
  const listed = domains.slice(0, MAX_LISTED);

  const submit = async () => {
    setBusy(true);
    try {
      const res = await api.bulkUnlinkDomains(
        domains.map((d) => d.id),
        mode
      );
      for (const id of extractJobIds(res)) {
        trackJob(id, { title: "Remove unlinked domains from machine", onDone: () => onDone?.() });
      }
      invalidatePickerCache("domains");
      if (res.warnings.length || res.skipped.length) {
        toast.warning(`Unlinked ${res.unlinked} domain${res.unlinked === 1 ? "" : "s"} with warnings`, {
          description: [...res.warnings, ...res.skipped.map((s) => s.error ?? s.id)].join("\n"),
        });
      } else {
        toast.success(`Unlinked ${res.unlinked} domain${res.unlinked === 1 ? "" : "s"}`);
      }
      onDone?.();
      onOpenChange(false);
    } catch (e) {
      toast.error("Couldn't unlink", { description: errorMessage(e) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(o) => !busy && onOpenChange(o)}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>
            {n === 1 ? `Unlink ${domains[0].fqdn}?` : `Unlink ${n} domain${n === 1 ? "" : "s"}?`}
          </DialogTitle>
          <DialogDescription>
            Configuratix forgets the machine and nginx config link, so these domains are never re-applied or re-synced. The
            domains stay in your list.
          </DialogDescription>
        </DialogHeader>

        <div className="max-h-40 space-y-0.5 overflow-y-auto font-data text-[12px] text-muted-foreground">
          {listed.map((d) => (
            <div key={d.id} className="truncate">
              {d.assigned_machine_id ? `${d.fqdn} → ${d.machine_name}` : `${d.fqdn} · not linked`}
            </div>
          ))}
          {n > MAX_LISTED && <div>+{n - MAX_LISTED} more</div>}
        </div>

        <div className="space-y-1.5">
          <div className="flex items-center gap-2">
            <Checkbox
              id="unlink-forget"
              checked={forget}
              onCheckedChange={(v) => setForget(v === true)}
              disabled={busy}
            />
            <Label htmlFor="unlink-forget" className="text-[13px]">
              Only forget — don&apos;t touch the machine
            </Label>
          </div>
          <p className="text-xs text-muted-foreground">
            Use when the machine is offline or already gone. Its nginx files stay in place; you can purge them later from the
            machine&apos;s Domains tab.
          </p>
        </div>

        {mode === "remove" && linked > 0 && (
          <p className="text-xs text-muted-foreground">
            Their nginx files are removed from each machine in one transaction per machine (nginx is tested and reloaded;
            changes roll back on failure).
          </p>
        )}

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)} disabled={busy}>
            Cancel
          </Button>
          <Button variant="destructive" onClick={submit} disabled={busy || n === 0}>
            {busy && <Spinner />}
            {n === 1 ? "Unlink" : `Unlink ${n}`}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
