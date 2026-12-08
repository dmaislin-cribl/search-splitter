import { Alert, Button, Modal } from '@capra/core';
import { type ReactNode, useState } from 'react';
import { createRoot } from 'react-dom/client';

interface ConfirmOptions {
  title: string;
  content?: ReactNode;
  confirmButtonText?: string;
  cancelButtonText?: string;
  onConfirm?: () => unknown;
  onClose?: () => void;
}

type Tone = 'warning' | 'danger';

/**
 * Capra's Modal.warning / Modal.danger have no close X and no Cancel, so Escape was the only way out.
 * These open the full Capra Modal instead: a close X in the header, Cancel, Escape, and the confirm
 * button in the warning or danger tone. The confirm button shows a pending state while onConfirm runs.
 */
function open(tone: Tone, o: ConfirmOptions): { close: () => void } {
  const mount = document.createElement('div');
  document.body.appendChild(mount);
  const root = createRoot(mount);
  let done = false;
  const unmount = () => {
    if (done) return;
    done = true;
    o.onClose?.();
    // Let the close animation finish before removing the tree.
    setTimeout(() => {
      root.unmount();
      mount.remove();
    }, 200);
  };
  let closeRef = () => {};

  function Confirm() {
    const [isOpen, setOpen] = useState(true);
    const [pending, setPending] = useState(false);
    const close = () => {
      setOpen(false);
      unmount();
    };
    closeRef = close;
    const confirm = async () => {
      setPending(true);
      try {
        await o.onConfirm?.();
      } finally {
        setPending(false);
        close();
      }
    };
    return (
      <Modal
        isOpen={isOpen}
        onIsOpenChange={(v) => { if (!v) close(); }}
        title={o.title}
        footer={
          <Modal.FooterActions>
            <Button variant="secondary" onClick={close}>{o.cancelButtonText ?? 'Cancel'}</Button>
            <Button variant="primary" appearance={tone === 'danger' ? 'danger' : 'default'} pending={pending} onClick={confirm}>
              {o.confirmButtonText ?? 'OK'}
            </Button>
          </Modal.FooterActions>
        }
      >
        {typeof o.content === 'string' || o.content === undefined ? (
          <Alert appearance={tone} layout="inline">{o.content}</Alert>
        ) : (
          o.content
        )}
      </Modal>
    );
  }

  root.render(<Confirm />);
  return { close: () => closeRef() };
}

export const confirmWarning = (o: ConfirmOptions) => open('warning', o);
export const confirmDanger = (o: ConfirmOptions) => open('danger', o);
