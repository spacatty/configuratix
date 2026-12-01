package handlers

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"strings"

	"configuratix/backend/internal/database"
	"configuratix/backend/internal/jobs"
	"configuratix/backend/internal/models"
	"configuratix/backend/internal/templates"

	"github.com/google/uuid"
	"github.com/gorilla/mux"
	"github.com/jmoiron/sqlx"
	"github.com/lib/pq"
)

// Unlink modes: "remove" deletes the domains' nginx files on their machines (one transactional
// remove_domains job per machine) before forgetting them; "forget" only drops what Configuratix
// remembers (machine + nginx config link) and leaves the machine untouched.
const (
	UnlinkModeRemove = "remove"
	UnlinkModeForget = "forget"
)

type unlinkQuerier interface {
	sqlx.Queryer
	sqlx.QueryerContext
}

// queueRemoveDomains creates one remove_domains job removing fqdns from a machine.
// Returns nil (no error) when the machine has no agent.
func queueRemoveDomains(ctx context.Context, q unlinkQuerier, machineID uuid.UUID, fqdns []string, createdBy *uuid.UUID) (*models.Job, error) {
	var agentID *uuid.UUID
	if err := sqlx.Get(q, &agentID, "SELECT agent_id FROM machines WHERE id = $1", machineID); err != nil || agentID == nil {
		return nil, nil
	}
	spec, err := jobs.FromTemplate("remove_domains", map[string]string{"domains": strings.Join(fqdns, ",")})
	if err != nil {
		return nil, err
	}
	spec.AgentID = *agentID
	spec.EntityType = jobs.EntityMachine
	spec.EntityID = machineID.String()
	spec.CreatedBy = createdBy
	spec.PendingTimeoutSeconds = removeDomainPendingTimeout
	return jobs.Create(ctx, q, spec)
}

// unlinkDomains clears the machine + nginx config links of the given domains in one transaction,
// so nothing re-applies them. In remove mode it also queues one remove_domains job per machine;
// those domains show apply_status=removing (last_job_id = that job) until it finishes.
// allowedMachines (when non-nil) lists the machines the caller may manage; a domain that moved to
// another machine since the permission check aborts the whole unlink.
func unlinkDomains(ctx context.Context, db *database.DB, ids []uuid.UUID, mode string, createdBy *uuid.UUID,
	allowedMachines map[uuid.UUID]bool) (int64, []*models.Job, []string, error) {
	tx, err := db.Beginx()
	if err != nil {
		return 0, nil, nil, err
	}
	defer tx.Rollback()

	var rows []struct {
		ID          uuid.UUID  `db:"id"`
		FQDN        string     `db:"fqdn"`
		MachineID   *uuid.UUID `db:"assigned_machine_id"`
		MachineName *string    `db:"machine_name"`
	}
	if err := tx.Select(&rows, `SELECT d.id, d.fqdn, d.assigned_machine_id, COALESCE(m.title, m.hostname) AS machine_name
		FROM domains d LEFT JOIN machines m ON m.id = d.assigned_machine_id
		WHERE d.id = ANY($1) FOR UPDATE OF d`, pq.Array(ids)); err != nil {
		return 0, nil, nil, err
	}

	type machineBatch struct {
		name    string
		fqdns   []string
		domains []uuid.UUID
	}
	batches := map[uuid.UUID]*machineBatch{}
	var order []uuid.UUID
	warnings := []string{}
	for _, d := range rows {
		if d.MachineID != nil && allowedMachines != nil && !allowedMachines[*d.MachineID] {
			return 0, nil, nil, fmt.Errorf("%s moved to another machine meanwhile; reload and try again", d.FQDN)
		}
	}
	for _, d := range rows {
		if d.MachineID == nil || mode != UnlinkModeRemove {
			continue
		}
		n, err := templates.NormalizeFQDN(d.FQDN)
		if err != nil {
			warnings = append(warnings, fmt.Sprintf("%s: not a valid name, forgotten without removing files", d.FQDN))
			continue
		}
		b := batches[*d.MachineID]
		if b == nil {
			b = &machineBatch{name: d.MachineID.String()}
			if d.MachineName != nil && *d.MachineName != "" {
				b.name = *d.MachineName
			}
			batches[*d.MachineID] = b
			order = append(order, *d.MachineID)
		}
		b.fqdns = append(b.fqdns, n)
		b.domains = append(b.domains, d.ID)
	}

	// Queued applies/landing deploys for these domains must never run after the unlink:
	// cancel pending ones and ask running ones to stop.
	idStrs := make([]string, len(ids))
	for i, id := range ids {
		idStrs[i] = id.String()
	}
	if _, err := tx.Exec(`UPDATE jobs SET status = 'cancelled', cancel_requested = true, finished_at = NOW(),
			error_message = 'Cancelled: domain unlinked', updated_at = NOW()
		WHERE entity_type = 'domain' AND entity_id = ANY($1) AND status = 'pending'`, pq.Array(idStrs)); err != nil {
		return 0, nil, nil, err
	}
	if _, err := tx.Exec(`UPDATE jobs SET cancel_requested = true, updated_at = NOW()
		WHERE entity_type = 'domain' AND entity_id = ANY($1) AND status = 'running'`, pq.Array(idStrs)); err != nil {
		return 0, nil, nil, err
	}

	// Forget everything first, then mark the domains whose removal job was queued.
	res, err := tx.Exec(`UPDATE domains SET assigned_machine_id = NULL,
			status = CASE WHEN status IN ('linked', 'healthy', 'unhealthy', 'proxied') THEN 'idle' ELSE status END,
			apply_status = NULL, last_job_id = NULL, last_apply_error = NULL, updated_at = NOW()
		WHERE id = ANY($1)`, pq.Array(ids))
	if err != nil {
		return 0, nil, nil, err
	}
	if _, err := tx.Exec(`DELETE FROM domain_config_links WHERE domain_id = ANY($1)`, pq.Array(ids)); err != nil {
		return 0, nil, nil, err
	}

	var created []*models.Job
	for _, machineID := range order {
		b := batches[machineID]
		job, err := queueRemoveDomains(ctx, tx, machineID, b.fqdns, createdBy)
		if err != nil {
			return 0, nil, nil, fmt.Errorf("cannot queue removal on %s: %w", b.name, err)
		}
		if job == nil {
			warnings = append(warnings, fmt.Sprintf("%s has no agent: %d domain(s) forgotten without removing files", b.name, len(b.fqdns)))
			continue
		}
		if _, err := tx.Exec(`UPDATE domains SET apply_status = 'removing', last_job_id = $1 WHERE id = ANY($2)`,
			job.ID, pq.Array(b.domains)); err != nil {
			return 0, nil, nil, err
		}
		created = append(created, job)
	}

	if err := tx.Commit(); err != nil {
		return 0, nil, nil, err
	}
	n, _ := res.RowsAffected()
	return n, created, warnings, nil
}

// BulkUnlinkDomains: POST /api/domains/bulk/unlink {"domain_ids": [...], "mode": "remove"|"forget"}
// → {"unlinked": n, "jobs": [...], "warnings": [...], "skipped": [{id, error}]}
func (h *DomainsHandler) BulkUnlinkDomains(w http.ResponseWriter, r *http.Request) {
	claims, userID, ok := requestClaims(r)
	if !ok {
		http.Error(w, "Unauthorized", http.StatusUnauthorized)
		return
	}
	var req struct {
		DomainIDs []string `json:"domain_ids"`
		Mode      string   `json:"mode"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		http.Error(w, "Invalid request body", http.StatusBadRequest)
		return
	}
	if req.Mode == "" {
		req.Mode = UnlinkModeRemove
	}
	if req.Mode != UnlinkModeRemove && req.Mode != UnlinkModeForget {
		http.Error(w, `mode must be "remove" or "forget"`, http.StatusBadRequest)
		return
	}
	ids, skipped := h.accessibleDomainIDs(claims, userID, req.DomainIDs)
	if skipped == nil {
		skipped = []bulkCheckResult{}
	}

	// The user must also be allowed to manage every machine a domain is unlinked from.
	var allowed []uuid.UUID
	var canManage map[uuid.UUID]bool
	if len(ids) > 0 {
		var assigned []struct {
			ID        uuid.UUID  `db:"id"`
			MachineID *uuid.UUID `db:"assigned_machine_id"`
		}
		if err := h.db.Select(&assigned, `SELECT id, assigned_machine_id FROM domains WHERE id = ANY($1)`, pq.Array(ids)); err != nil {
			http.Error(w, "Failed to load domains", http.StatusInternalServerError)
			return
		}
		canManage = map[uuid.UUID]bool{}
		for _, d := range assigned {
			if d.MachineID != nil {
				ok, seen := canManage[*d.MachineID]
				if !seen {
					ok = canManageMachineID(h.db, r, *d.MachineID)
					canManage[*d.MachineID] = ok
				}
				if !ok {
					skipped = append(skipped, bulkCheckResult{ID: d.ID.String(), Error: "access denied to the assigned machine"})
					continue
				}
			}
			allowed = append(allowed, d.ID)
		}
	}
	if len(allowed) == 0 {
		writeJSON(w, http.StatusOK, map[string]interface{}{"unlinked": 0, "jobs": []interface{}{}, "warnings": []string{}, "skipped": skipped})
		return
	}

	n, created, warnings, err := unlinkDomains(r.Context(), h.db, allowed, req.Mode, &userID, onlyTrue(canManage))
	if err != nil {
		log.Printf("bulk unlink domains: %v", err)
		http.Error(w, "Failed to unlink domains: "+err.Error(), errorStatus(err))
		return
	}
	writeJSON(w, http.StatusOK, map[string]interface{}{"unlinked": n, "jobs": jobsResponse(created), "warnings": warnings, "skipped": skipped})
}

// PurgeMachineDomainFiles: POST /api/machines/{id}/domains/purge {"fqdns": [...]}
// Removes leftover nginx files (site configs and passthrough markers) of domains that are not
// linked to this machine in Configuratix. Linked domains must be unlinked instead.
func (h *MachineNginxHandler) PurgeMachineDomainFiles(w http.ResponseWriter, r *http.Request) {
	machineID, err := uuid.Parse(mux.Vars(r)["id"])
	if err != nil {
		http.Error(w, "Invalid machine ID", http.StatusBadRequest)
		return
	}
	if !canManageMachineID(h.db, r, machineID) {
		http.Error(w, "Access denied", http.StatusForbidden)
		return
	}
	var req struct {
		FQDNs []string `json:"fqdns"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		http.Error(w, "Invalid request body", http.StatusBadRequest)
		return
	}
	list, err := templates.NormalizeFQDNList(strings.Join(req.FQDNs, ","))
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	fqdns := strings.Split(list, ",")

	var linked []string
	if err := h.db.Select(&linked, `SELECT fqdn FROM domains WHERE assigned_machine_id = $1`, machineID); err != nil {
		http.Error(w, "Failed to load domains", http.StatusInternalServerError)
		return
	}
	linkedSet := map[string]bool{}
	for _, f := range linked {
		linkedSet[fileFQDN(f)] = true
	}
	for _, f := range fqdns {
		if linkedSet[f] {
			http.Error(w, f+" is linked to this machine; unlink it instead", http.StatusConflict)
			return
		}
	}

	job, err := queueRemoveDomains(r.Context(), h.db, machineID, fqdns, jobs.UserID(r))
	if err != nil {
		http.Error(w, err.Error(), errorStatus(err))
		return
	}
	if job == nil {
		http.Error(w, "Machine has no agent connected", http.StatusConflict)
		return
	}
	writeJSON(w, http.StatusAccepted, map[string]interface{}{"jobs": jobsResponse([]*models.Job{job}), "job_id": job.ID})
}

func onlyTrue(m map[uuid.UUID]bool) map[uuid.UUID]bool {
	out := map[uuid.UUID]bool{}
	for k, v := range m {
		if v {
			out[k] = true
		}
	}
	return out
}
