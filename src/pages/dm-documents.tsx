import { useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Archive, Download, FileText, Loader2, RotateCcw, Upload } from "lucide-react";

/**
 * Documents — this site's own files.
 *
 * Drop a file (or pick one), give it a name in the system ("Contract"),
 * and it is on file for this site. The same page is in every site's rail
 * because it is in the shared base, and what it lists is only ever the
 * site the address names.
 *
 * Only an administrator sees Archive. It is not a delete: the file and
 * its bytes stay, and the Archived view brings it back. Hiding the
 * button is presentation; the server refuses the call from anybody else.
 */

type Doc = {
  id: string; title: string; filename: string; sizeBytes: number;
  uploadedAt: string; uploadedBy: string; archived: boolean;
  archivedAt: string | null; archivedBy: string; archiveNote: string;
};
type Answer = {
  documents: Doc[]; archivedCount: number; canArchive: boolean;
  maxBytes: number; extensions: string[];
};

const size = (n: number): string =>
  n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB`
    : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} bytes`;

const when = (iso: string): string =>
  new Date(iso).toLocaleString("en-US", {
    month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit",
  });

const api = async (path: string, init?: RequestInit) => {
  const res = await fetch(`/api/dutch-miller${path}`, init);
  const out = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(out.error ?? "That did not work.");
  return out;
};

export function DmDocumentsPage() {
  const qc = useQueryClient();
  const [archivedView, setArchivedView] = useState(false);
  const [files, setFiles] = useState<File[]>([]);
  const [name, setName] = useState("");
  const [over, setOver] = useState(false);
  const [error, setError] = useState("");
  const [archiving, setArchiving] = useState<Doc | null>(null);
  const [why, setWhy] = useState("");
  const pick = useRef<HTMLInputElement>(null);

  const q = useQuery({
    queryKey: ["dm-documents", archivedView],
    queryFn: async () => (await api(`/documents${archivedView ? "?archived=1" : ""}`)) as Answer,
  });
  const refresh = () => qc.invalidateQueries({ queryKey: ["dm-documents"] });

  const take = (list: FileList | File[]) => {
    const next = Array.from(list);
    if (next.length === 0) return;
    setError("");
    setFiles(next);
    // One file: the name box is for it. Several: each takes its own
    // filename, so one typed name is never stamped on all of them.
    if (next.length > 1) setName("");
  };

  const upload = useMutation({
    mutationFn: async () => {
      for (const f of files) {
        await api("/documents", {
          method: "POST",
          headers: {
            "content-type": "application/octet-stream",
            "x-filename": encodeURIComponent(f.name),
            "x-title": encodeURIComponent(files.length === 1 ? name : ""),
          },
          body: await f.arrayBuffer(),
        });
      }
    },
    onSuccess: () => { setFiles([]); setName(""); setError(""); refresh(); },
    onError: (e: Error) => setError(e.message),
  });

  const archive = useMutation({
    mutationFn: async () => {
      await api(`/documents/${archiving!.id}/archive`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ note: why }),
      });
    },
    onSuccess: () => { setArchiving(null); setWhy(""); setError(""); refresh(); },
    onError: (e: Error) => setError(e.message),
  });

  const restore = useMutation({
    mutationFn: async (id: string) => { await api(`/documents/${id}/restore`, { method: "POST" }); },
    onSuccess: () => refresh(),
    onError: (e: Error) => setError(e.message),
  });

  const data = q.data;
  const canArchive = data?.canArchive ?? false;

  return (
    <div className="w-full space-y-4 p-6" data-testid="dm-documents">
      <div>
        <h1 className="text-xl font-semibold">Documents</h1>
        <p className="text-sm text-muted-foreground">
          Files for this site only: contracts, certificates, agreements. Nobody at another
          site can see them.
        </p>
      </div>

      {!archivedView && (
        <div
          data-testid="dm-documents-drop"
          onDragOver={(e) => { e.preventDefault(); setOver(true); }}
          onDragLeave={() => setOver(false)}
          onDrop={(e) => { e.preventDefault(); setOver(false); take(e.dataTransfer.files); }}
          className={`rounded-xl border-2 border-dashed p-6 text-center transition-colors ${
            over ? "border-emerald-500 bg-emerald-50" : "border-border bg-card"}`}
        >
          <Upload className="mx-auto mb-2 h-6 w-6 text-muted-foreground" />
          <p className="text-sm">
            Drag a file here, or{" "}
            <button type="button" className="font-medium underline"
              onClick={() => pick.current?.click()}>choose a file</button>
          </p>
          <p className="mt-1 text-xs text-muted-foreground">
            PDF, Word, Excel, PowerPoint, text, pictures and zip files, up to{" "}
            {data ? size(data.maxBytes) : "20 MB"}.
          </p>
          <input
            ref={pick} type="file" multiple hidden data-testid="dm-documents-input"
            onChange={(e) => { if (e.target.files) take(e.target.files); e.target.value = ""; }}
          />

          {files.length > 0 && (
            <div className="mx-auto mt-4 max-w-md space-y-2 text-left">
              <ul className="text-sm">
                {files.map((f) => (
                  <li key={f.name + f.size} className="flex items-center gap-2">
                    <FileText className="h-4 w-4 shrink-0" />
                    <span className="truncate">{f.name}</span>
                    <span className="text-xs text-muted-foreground">{size(f.size)}</span>
                  </li>
                ))}
              </ul>
              {files.length === 1 && (
                <label className="block text-sm">
                  Name in the system
                  <input
                    value={name} onChange={(e) => setName(e.target.value)} maxLength={120}
                    placeholder="e.g. Contract" aria-label="Name in the system"
                    className="mt-1 w-full rounded-md border px-3 py-2 text-sm"
                  />
                </label>
              )}
              <div className="flex gap-2">
                <button
                  type="button" disabled={upload.isPending}
                  onClick={() => upload.mutate()}
                  className="inline-flex items-center gap-2 rounded-md bg-foreground px-4 py-2 text-sm text-background disabled:opacity-60"
                >
                  {upload.isPending && <Loader2 className="h-4 w-4 animate-spin" />}
                  Upload {files.length > 1 ? `${files.length} files` : "file"}
                </button>
                <button type="button" onClick={() => { setFiles([]); setName(""); }}
                  className="rounded-md border px-4 py-2 text-sm">Clear</button>
              </div>
            </div>
          )}
        </div>
      )}

      {error && <p role="alert" className="text-sm text-red-700">{error}</p>}

      {canArchive && (
        <div className="flex gap-2 text-sm">
          <button type="button" onClick={() => setArchivedView(false)}
            className={`rounded-full border px-3 py-1 ${!archivedView ? "bg-foreground text-background" : ""}`}>
            Files
          </button>
          <button type="button" onClick={() => setArchivedView(true)}
            className={`rounded-full border px-3 py-1 ${archivedView ? "bg-foreground text-background" : ""}`}>
            Archived ({data?.archivedCount ?? 0})
          </button>
        </div>
      )}

      <div className="rounded-xl border bg-card">
        {q.isLoading && <p className="p-4 text-sm text-muted-foreground">Loading…</p>}
        {data && data.documents.length === 0 && (
          <p className="p-4 text-sm text-muted-foreground">
            {archivedView ? "Nothing has been archived." : "No files yet."}
          </p>
        )}
        {data?.documents.map((d) => (
          <div key={d.id} data-testid="dm-document-row"
            className="flex items-center gap-3 border-b p-3 last:border-b-0">
            <FileText className="h-5 w-5 shrink-0 text-muted-foreground" />
            <div className="min-w-0 flex-1">
              <div className="truncate font-medium">{d.title}</div>
              <div className="truncate text-xs text-muted-foreground">
                {d.filename} · {size(d.sizeBytes)} · {when(d.uploadedAt)} · {d.uploadedBy}
              </div>
              {d.archived && (
                <div className="text-xs text-amber-700">
                  Archived {d.archivedAt ? when(d.archivedAt) : ""} by {d.archivedBy}: {d.archiveNote}
                </div>
              )}
            </div>
            <a href={`/api/dutch-miller/documents/${d.id}/file`}
              className="inline-flex items-center gap-1 rounded-md border px-3 py-1.5 text-sm"
              aria-label={`Download ${d.title}`}>
              <Download className="h-4 w-4" /> Download
            </a>
            {canArchive && !d.archived && (
              <button type="button" onClick={() => { setArchiving(d); setWhy(""); setError(""); }}
                className="inline-flex items-center gap-1 rounded-md border px-3 py-1.5 text-sm"
                aria-label={`Archive ${d.title}`}>
                <Archive className="h-4 w-4" /> Archive
              </button>
            )}
            {canArchive && d.archived && (
              <button type="button" onClick={() => restore.mutate(d.id)}
                className="inline-flex items-center gap-1 rounded-md border px-3 py-1.5 text-sm"
                aria-label={`Restore ${d.title}`}>
                <RotateCcw className="h-4 w-4" /> Restore
              </button>
            )}
          </div>
        ))}
      </div>

      {archiving && (
        <div role="dialog" aria-label="Archive this file"
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4">
          <div className="w-full max-w-md space-y-3 rounded-xl bg-white p-5 shadow-xl">
            <h2 className="font-semibold">Archive “{archiving.title}”?</h2>
            <p className="text-sm text-muted-foreground">
              It leaves the list for everyone but administrators. It is not deleted, and you can
              restore it from Archived.
            </p>
            <label className="block text-sm">
              Why is it being archived?
              <input value={why} onChange={(e) => setWhy(e.target.value)} maxLength={500}
                aria-label="Reason for archiving"
                className="mt-1 w-full rounded-md border px-3 py-2 text-sm" />
            </label>
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setArchiving(null)}
                className="rounded-md border px-4 py-2 text-sm">Cancel</button>
              <button type="button" disabled={archive.isPending || why.trim().length < 5}
                onClick={() => archive.mutate()}
                className="rounded-md bg-foreground px-4 py-2 text-sm text-background disabled:opacity-60">
                Archive file
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
