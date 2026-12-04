/**
 * The words under a message the server does not have yet (ACH-228, ACH-D190), in the caption slot
 * under the bubble where "Queued" goes: "Sending" or "Queued", or "Not sent: <reason>" with Retry
 * and Remove. The transcript, channels and the quick window all show it.
 */
import { captionText, type ShownSend } from '../outbox.ts';
import { outbox } from '../sendQueue.ts';
import { TextButton } from '../ui/common.tsx';

export function SendCaption({ shown }: { shown: Pick<ShownSend<unknown>, 'caption' | 'send'> }) {
  const text = captionText(shown);
  if (shown.caption !== 'failed') return <span data-send-state={shown.caption}>{text}</span>;
  return (
    <span data-send-state="failed" className="inline-flex flex-wrap items-center gap-x-1">
      <span>{text}</span>
      <TextButton onClick={() => outbox.retry(shown.send.id)}>Retry</TextButton>
      <TextButton onClick={() => outbox.remove(shown.send.id)}>Remove</TextButton>
    </span>
  );
}
