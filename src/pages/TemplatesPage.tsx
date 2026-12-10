import {
  Alert,
  Breadcrumb,
  Breadcrumbs,
  Button,
  EmptyState,
  IconButton,
  Modal,
  PageHeader,
  Spinner,
  Table,
  Text,
  TextArea,
  Toast,
  defineColumns,
} from '@capra/core';
import { Copy, Download, Reload, Trash, Upload } from '@capra/icons';
import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { fmtEstimate } from '../../shared/suggest';
import { exportTemplates, parseTemplateFile, type RunTemplate } from '../../shared/templates';
import HelpTip from '../components/HelpTip';
import { DELIVERY_LABEL } from '../components/newrun/parts';
import { store } from '../lib/clients';
import { fmtTime } from '../lib/format';
import { choiceFor, templateRunState } from '../lib/templates';
import { confirmDanger } from '../lib/confirm';

type Row = { id: string; name: string; description: string; delivery: string; range: string; updated: string; t: RunTemplate };

function toRow(t: RunTemplate): Row {
  return {
    id: t.id,
    name: t.name,
    description: t.description ?? '',
    delivery: DELIVERY_LABEL[choiceFor(t.config)] ?? t.config.delivery,
    range: t.rangeSeconds ? fmtEstimate(t.rangeSeconds) : '—',
    updated: fmtTime(Math.floor(t.updatedAt / 1000), t.config.timeZone).slice(0, 16),
    t,
  };
}

/**
 * Templates page: saved run settings (Save as template in New run or Run detail). Start a run from
 * one, delete it, or move templates between organizations as JSON (Export / Import).
 */
export default function TemplatesPage() {
  const navigate = useNavigate();
  const [rows, setRows] = useState<Row[]>();
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(false);
  const [exportText, setExportText] = useState<string>();
  const [importOpen, setImportOpen] = useState(false);
  const [importText, setImportText] = useState('');
  const [importing, setImporting] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(undefined);
    try {
      setRows((await store.templates()).map(toRow));
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const use = (t: RunTemplate) => navigate('/runs/new', { state: templateRunState(t, Math.floor(Date.now() / 1000)) });

  const remove = (t: RunTemplate) =>
    confirmDanger({
      title: `Delete template "${t.name}"?`,
      content: 'Only the template is deleted. Runs and schedules started from it are not touched. This can\'t be undone.',
      confirmButtonText: 'Delete template',
      onConfirm: async () => {
        try {
          await store.deleteTemplate(t.id);
          Toast.success(`Deleted template "${t.name}".`);
        } catch (e) {
          Toast.error(`Could not delete "${t.name}": ${e instanceof Error ? e.message : String(e)}`);
        }
        await load();
      },
    });

  const download = () => {
    if (!exportText) return;
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([exportText], { type: 'application/json' }));
    a.download = 'search-splitter-templates.json';
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  };

  async function doImport() {
    const { templates, problems } = parseTemplateFile(importText, Date.now());
    if (!templates.length) {
      Toast.error(problems[0] ?? 'Nothing to import.');
      return;
    }
    setImporting(true);
    try {
      for (const t of templates) await store.saveTemplate(t);
      Toast.success(`Imported ${templates.length} ${templates.length === 1 ? 'template' : 'templates'}${problems.length ? `; skipped ${problems.length}: ${problems.join(' ')}` : ''}.`);
      setImportOpen(false);
      setImportText('');
    } catch (e) {
      Toast.error(`Could not import: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setImporting(false);
      await load();
    }
  }

  const columns = defineColumns<Row>([
    { id: 'name', label: 'Template', allowsHiding: false },
    { id: 'description', label: 'Description' },
    { id: 'delivery', label: 'Delivery' },
    { id: 'range', label: 'Default range' },
    { id: 'updated', label: 'Saved' },
  ]);

  return (
    <>
      <PageHeader
        breadcrumbs={<Breadcrumbs><Breadcrumb href="/runs/new">New run</Breadcrumb><Breadcrumb>Templates</Breadcrumb></Breadcrumbs>}
        actions={
          <div className="row-tight">
            <HelpTip placement="bottom" label="Templates" text="A template is a run's settings under a name. Save one from New run or a run's page (Save as template). Start a run from it here or in New run; the range defaults to the same length of time, ending now." />
            <IconButton icon={Reload} aria-label="Refresh" variant="tertiary" onClick={() => void load()} />
            <Button variant="secondary" leadingIcon={Upload} onClick={() => setImportOpen(true)}>Import</Button>
            <Button variant="secondary" leadingIcon={Download} disabled={!rows?.length} onClick={() => setExportText(JSON.stringify(exportTemplates(rows!.map((r) => r.t), Date.now()), null, 2))}>Export</Button>
          </div>
        }
      />
      <div className="content">
        <div className="span-12">
          <Text variant="body-sm-normal" color="subtle">
            Templates are kept in the app&apos;s KV store, shared by everyone who uses the app in this organization. Export moves them to another organization as JSON; destinations and Worker Groups must exist there too.
          </Text>
        </div>
        {error && <div className="span-12"><Alert appearance="danger" title="Could not list templates">{error}</Alert></div>}
        <div className="span-12 stack-sm">
          {!rows && loading ? (
            <Spinner title="Loading templates" />
          ) : rows && rows.length === 0 ? (
            <EmptyState
              illustration="EmptyFolder"
              title="No templates yet"
              description="Set up a run in New run, or open a run you want to repeat, and choose Save as template."
            />
          ) : rows ? (
            <Table
              aria-label="Templates"
              columns={columns}
              items={rows}
              visibleColumns={['name', 'description', 'delivery', 'range', 'updated']}
              density="compact"
              renderActionColumn={(r) => (
                <div className="row-tight">
                  <Button size="sm" variant="secondary" onClick={() => use(r.t)}>Start a run</Button>
                  <IconButton icon={Trash} size="sm" variant="tertiary" aria-label={`Delete template ${r.name}`} onClick={() => remove(r.t)} />
                </div>
              )}
            />
          ) : null}
        </div>
      </div>
      <Modal
        isOpen={exportText !== undefined}
        size="lg"
        title="Export templates"
        onIsOpenChange={(o) => !o && setExportText(undefined)}
        onClose={() => setExportText(undefined)}
        footer={
          <Modal.FooterActions>
            <Button variant="tertiary" onClick={() => setExportText(undefined)}>Close</Button>
            <Button variant="secondary" leadingIcon={Copy} onClick={() => navigator.clipboard.writeText(exportText ?? '').then(() => Toast.success('Copied.'), () => Toast.error('Could not copy.'))}>Copy</Button>
            <Button variant="primary" leadingIcon={Download} onClick={download}>Download</Button>
          </Modal.FooterActions>
        }
      >
        <div className="stack-sm">
          <Text variant="body-sm-normal" color="subtle">{`${rows?.length ?? 0} ${rows?.length === 1 ? 'template' : 'templates'}. Check the extra fields and URLs before sharing the file: they are exported as saved.`}</Text>
          <TextArea label="Templates JSON" readOnly autoSize={{ minRows: 8, maxRows: 20 }} value={exportText ?? ''} onChange={() => undefined} />
        </div>
      </Modal>
      <Modal
        isOpen={importOpen}
        size="lg"
        title="Import templates"
        onIsOpenChange={(o) => !o && setImportOpen(false)}
        onClose={() => setImportOpen(false)}
        footer={
          <Modal.FooterActions>
            <Button variant="tertiary" onClick={() => setImportOpen(false)}>Cancel</Button>
            <Button variant="primary" pending={importing} disabled={!importText.trim()} onClick={() => void doImport()}>Import</Button>
          </Modal.FooterActions>
        }
      >
        <div className="stack-sm">
          <Text variant="body-sm-normal" color="subtle">Paste the JSON from Export (or one template). Each template is added as a new one, so nothing here is overwritten. Nothing runs until you start a run from it.</Text>
          <TextArea label="Templates JSON" autoSize={{ minRows: 8, maxRows: 20 }} value={importText} onChange={setImportText} />
        </div>
      </Modal>
    </>
  );
}

