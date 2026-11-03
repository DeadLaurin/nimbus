import { Check, Copy, ExternalLink, Link2 } from 'lucide-react';
import type { FileItem } from '../lib/types';
import { copyText, formatBytes } from '../lib/utils';
import { Button, CopyButton, Modal } from './ui';

export function UploadSuccessDialog({
  files,
  copiedAutomatically,
  canManage = true,
  onClose,
}: {
  files: FileItem[];
  copiedAutomatically: boolean;
  canManage?: boolean;
  onClose: () => void;
}) {
  const first = files[0];
  return (
    <Modal
      open={files.length > 0}
      onClose={onClose}
      title="Upload complete"
      description={copiedAutomatically ? 'The first share link was copied to your clipboard.' : 'Your share links are ready.'}
      className="max-w-lg"
      footer={
        <>
          <Button variant="ghost" size="sm" onClick={onClose}>Done</Button>
          <Button
            size="sm"
            onClick={async () => {
              await copyText(files.map((file) => file.shareUrl || file.url).join('\n'));
            }}
          >
            <Copy className="size-3.5" aria-hidden="true" />
            Copy all links
          </Button>
        </>
      }
    >
      <div className="space-y-2">
        {files.map((file, index) => (
          <div key={file.id} className="rounded-xl border border-border/50 bg-input/20 p-3">
            <div className="flex items-start gap-2">
              <span className="mt-0.5 grid size-7 shrink-0 place-items-center rounded-lg bg-primary/10 text-primary">
                {index === 0 && copiedAutomatically ? <Check className="size-3.5" aria-hidden="true" /> : <Link2 className="size-3.5" aria-hidden="true" />}
              </span>
              <div className="min-w-0 flex-1">
                <p className="truncate text-xs font-semibold">{file.originalName}</p>
                <p className="mt-0.5 text-[10px] text-muted-foreground">{formatBytes(file.size)} · {file.expiresAt ? `expires ${new Date(file.expiresAt).toLocaleDateString()}` : 'no expiry'}</p>
                <p className="mt-1 break-all font-mono text-[10px] text-primary/90">{file.shareUrl || file.url}</p>
              </div>
            </div>
            <div className="mt-2 flex justify-end gap-2">
              <a href={file.shareUrl || file.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 rounded-md border border-border/50 px-2 py-1 text-[10px] font-medium text-muted-foreground hover:text-foreground">
                <ExternalLink className="size-3" aria-hidden="true" /> Open
              </a>
              <CopyButton value={file.shareUrl || file.url} label="Copy link" />
            </div>
          </div>
        ))}
        {first ? (
          <p className="text-center text-[10px] text-muted-foreground">
            {canManage
              ? 'Tip: the password, expiry and view limit can be changed later from the library.'
              : 'This upload was made without an account, so only the administrator can manage it later.'}
          </p>
        ) : null}
      </div>
    </Modal>
  );
}
