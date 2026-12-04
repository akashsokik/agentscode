/**
 * The message box, following MonoCode's Composer (inset layout): QuestionForm above
 * the box, the textarea, a toolbar with ToolButton, the ModelPicker trigger,
 * AccessPicker and ComposerAction, and the workspace bar under the box. As in MonoCode, `/` opens
 * the commands and skills picker and `@` the project files picker, right above the box.
 *
 * The footer is the quiet row (ACH-82, ACH-D119): no control in the toolbar is filled but Send, and
 * the line under the box names the folder in a word and says the context once.
 */
import { useAgentAllModels, useAgentEngines, useAgentModels, useMachines } from '../remote/machinesStore.ts';
import { editableHere } from '../remote/machines.ts';
import { Kbd } from '../ui/Kbd.tsx';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent, type KeyboardEvent, type ReactNode } from 'react';
import type { ComposerCommand } from '../../shared/composer.ts';
import { noProjectFolder, type Agent, type Approval, type AgentPatch, type Project } from '../../shared/types.ts';
import { useAgentCommands, useAgentFiles } from '../composer/catalog.ts';
import { mentionNames, mentionPhrases, useMentionHints } from '../composer/mentionHints.ts';
import { ModelPicker } from '../composer/ModelPicker.tsx';
import { CommandPicker, MentionPicker } from '../composer/Pickers.tsx';
import {
  applyMention,
  BUILTIN_COMMANDS,
  builtinCommand,
  isLeading,
  mentionTokenAt,
  rankCommands,
  rankMentions,
  replaceToken,
  slashTokenAt,
  withFolders,
  type MentionPick,
  type Token,
} from '../composer/tokens.ts';
import { api } from '../api.ts';
import { attempt, useApp, usageKey } from '../store.ts';
import { limitPlaceholder, windowsFor } from '../usageFormat.ts';
import { modelLabel } from '../format.ts';
import { ChipButton, TextButton, MenuLabel, MenuRow } from '../ui/common.tsx';
import { AccessPicker } from '../mono/AccessPicker.tsx';
import { ContextMeter } from '../mono/ContextMeter.tsx';
import { contextPercent } from '../../shared/contextUsage.ts';
import { APPROVAL_KEY_GUARD_MS } from '../approvalText.ts';
import { ArrowUp, Folder, GitBranch, ImagePlus, MoreHorizontal, RotateCcw, Settings, Square } from '../mono/icons.tsx';
import { Popover } from '../mono/Popover.tsx';
import { QuestionForm } from '../mono/QuestionForm.tsx';
import { isOtherOption, questionsFromUnknown, selectedAnswerLabels, type UserQuestionReply } from '../mono/userQuestion.ts';
import { imageFiles, MAX_IMAGES, pastedImages } from '../attachments.ts';
import { AttachFailures, AttachmentChip } from './ImageViews.tsx';
import { useComposerImages } from './useComposerImages.ts';
import { registerDraftStore } from '../draftStore.ts';
import { friendlyMachineName } from '../../shared/machineName.ts';
import { createStopConversationCountSelector, stopConversationLabel } from '../comms.ts';
import { sendToAgent } from '../sendQueue.ts';

const drafts = new Map<string, string>();
const stopConversationCountFor = createStopConversationCountSelector();
// Counted as unsent text, and kept across a reload in this tab (web/draftStore.ts).
registerDraftStore('agent', drafts);

function patch(agent: Agent, change: AgentPatch) {
  return attempt(() => api.updateAgent(agent.id, change));
}

/** MonoCode's ToolButton, as a ghost: no plate until it is pointed at or on. */
export function ToolButton({ active, disabled, label, onClick, children }: { active?: boolean; disabled?: boolean; label: string; onClick?: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
      className={`grid size-6.5 shrink-0 place-items-center rounded-md transition-colors duration-150 ${
        active ? 'bg-selection-emphasis text-content' : 'text-content/55 hover:bg-selection-hover hover:text-content'
      } disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-content/55`}
    >
      {children}
    </button>
  );
}

/** A key name in the composer's hints. */

/** MonoCode's ComposerAction: send, or stop while the agent works. */
function ComposerAction({ busy, hasValue, onSend, onStop, stopConversationCount = 0 }: { busy: boolean; hasValue: boolean; onSend: () => void; onStop: () => void; stopConversationCount?: number }) {
  if (busy && !hasValue) {
    const stopLabel = stopConversationLabel(stopConversationCount);
    return (
      // Neutral grey, never Send's bright fill: the two cannot be mistaken for each other (ACH-D119).
      <button type="button" data-composer-stop title={stopLabel} aria-label={stopLabel} onClick={onStop} className="grid size-6.5 shrink-0 place-items-center rounded-lg bg-content/14 text-content transition-[background-color,transform] duration-150 hover:bg-content/22 active:scale-[0.94]">
        <Square className="size-2.5 fill-current" strokeWidth={0} />
      </button>
    );
  }
  return (
    <button type="button" data-composer-send title={busy ? 'Queue message' : 'Send'} aria-label={busy ? 'Queue message' : 'Send'} disabled={!hasValue} onClick={onSend} className="composer-send primary-action grid size-6.5 shrink-0 place-items-center rounded-lg transition-[background-color,transform] duration-150 active:scale-[0.94] disabled:cursor-default disabled:active:scale-100">
      <ArrowUp className="size-3.5" strokeWidth={2.25} />
    </button>
  );
}

/** Answers a Claude AskUserQuestion through MonoCode's QuestionForm. */
export function QuestionPrompt({ approval, compact = false, asker }: { approval: Approval; compact?: boolean; asker?: Pick<Agent,'name'> }) {
  const [fullQuestion, setFullQuestion] = useState(false);
  const questions = useMemo(() => questionsFromUnknown({ questions: approval.questions ?? [] }), [approval.questions]);
  // Display attribution only: reply keys must remain the agent's original question text.
  const prompt = useMemo(() => ({ requestId: 0, title: approval.title, questions: asker ? questions.map(q=>({...q,prompt:`${asker.name} asks: ${q.prompt}`})) : questions }), [approval.title, questions, asker?.name]);
  const onReply = (_requestId: number, reply: UserQuestionReply) => {
    if (reply.kind === 'skipped') {
      void attempt(() => api.resolveApproval(approval.id, { allow: false, message: 'The user skipped the question.' }));
      return;
    }
    // Claude expects answers keyed by question text, with labels joined.
    const answers: Record<string, string> = {};
    for (const question of questions) {
      answers[question.prompt] = selectedAnswerLabels(question, reply).join(', ');
    }
    void attempt(() => api.resolveApproval(approval.id, { allow: true, answers }));
  };
  const one = questions[0];
  if (compact && !fullQuestion && questions.length === 1 && one && !one.multiSelect && one.options.length > 0 && one.options.length <= 3 && one.options.every(o => !o.description)) {
    return <div><p className="text-[13px] leading-relaxed">{asker ? `${asker.name} asks: ` : ''}{one.prompt}</p><div className="mt-2.5 flex flex-wrap gap-1.5">
      {one.options.map(o => <ChipButton key={o.id} onClick={() => isOtherOption(o) ? setFullQuestion(true) : onReply(0, {kind:'answered',answers:{[one.id]:[o.id]}})}>{o.label}</ChipButton>)}
      {one.allowCustom ? <TextButton onClick={() => setFullQuestion(true)}>Another answer</TextButton> : null}
    </div></div>;
  }
  return <QuestionForm prompt={prompt} onReply={onReply} compact={compact} />;
}

export function Composer({ agent, project, question, onSettings }: { agent: Agent; project: Project | undefined; question?: Approval; onSettings: () => void }) {
  // A machine's agent picks from that machine's models (ACH-88).
  const models = useAgentModels(agent);
  const allModels = useAgentAllModels(agent);
  const engines = useAgentEngines(agent);
  // An agent on a paired machine (ACH-88): the same composer; its folder word says which Mac.
  const machine = agent.machine;
  // Its access changes from here only where its Mac can take it (ACH-93); else no picker, as for a SuperAgent.
  const editable = editableHere(agent, useMachines());
  const [text, setText] = useState(() => drafts.get(agent.id) ?? '');
  const [sending, setSending] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const moreRef = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const images = useComposerImages(agent.id);
  const [dragging, setDragging] = useState(false);
  const busy = agent.status === 'working' || agent.status === 'waiting';
  // At a usage limit (ACH-183, ACH-D184): the placeholder says so, from the reading the footer polls.
  // Sending stays allowed. Past the window's reset, or once a reading is under 100%, it goes back.
  const usage = useApp(s => s.usage[usageKey(machine?.id, agent.engine)]?.usage);
  const label = modelLabel(agent, models);
  const atLimit = usage ? limitPlaceholder(agent.engine, windowsFor(usage.windows, [agent.model, label === 'Default' ? '' : label].filter(Boolean)), Date.now(), agent.name) : null;
  const canSend = (Boolean(text.trim()) || images.ready.length > 0) && !images.uploading && !sending;

  useEffect(() => { drafts.set(agent.id, text); }, [agent.id, text]);
  // Idle once it has held neither text nor images for a moment. The Enter that sends a message
  // empties it, so a second Enter right after is still the composer's and answers no approval.
  const blank = !text.trim() && !images.images.length;
  const [idle, setIdle] = useState(false);
  useEffect(() => {
    if (!blank) {
      setIdle(false);
      return;
    }
    const timer = window.setTimeout(() => setIdle(true), APPROVAL_KEY_GUARD_MS);
    return () => window.clearTimeout(timer);
  }, [blank]);
  useEffect(() => {
    const el = field.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 160)}px`;
  }, [text]);

  // ---- the `/` and `@` pickers (MonoCode's SkillPicker and FileMentionPicker) ----
  const [slash, setSlash] = useState<Token | null>(null);
  const [mention, setMention] = useState<Token | null>(null);
  const [active, setActive] = useState(0);
  const caretAfter = useRef<number | null>(null);
  const leading = slash ? isLeading(text, slash) : false;
  // Claude Code runs a command only when it starts the message; Codex gets the skill's
  // instructions wherever it is named (server/manager.ts).
  const slashOpen = Boolean(slash) && (leading || agent.engine !== 'claude');
  const mentionOpen = Boolean(mention) && !slashOpen;
  const agentCommands = useAgentCommands(agent.id, slashOpen);
  const agentFiles = useAgentFiles(agent.id, mentionOpen);
  const commands = useMemo(
    () => (slashOpen ? rankCommands([...(leading ? BUILTIN_COMMANDS : []), ...(agentCommands.value ?? [])], slash?.query ?? '') : []),
    [slashOpen, leading, agentCommands.value, slash?.query],
  );
  const folders = useMemo(() => withFolders(agentFiles.value?.files ?? []), [agentFiles.value]);
  // One @ picker: other agents and projects (references the agent is told about), then files.
  const allAgents = useApp(s => s.snapshot?.agents);
  const stopConversationCount = useApp(s => stopConversationCountFor(agent.id, s.snapshot?.messages, s.snapshot?.conversations));
  const allProjects = useApp(s => s.snapshot?.projects);
  const allIssues = useApp(s => s.snapshot?.super.issues);
  const phrases = useMemo(() => mentionPhrases(allIssues), [allIssues]);
  const hints = useMentionHints();
  const picks = useMemo(() => (mentionOpen
    ? rankMentions({
      agents: (allAgents ?? []).filter(a => a.id !== agent.id),
      projects: allProjects ?? [],
      issues: allIssues ?? [],
      files: folders,
      query: mention?.query ?? '',
    })
    : []), [mentionOpen, allAgents, allProjects, allIssues, agent.id, folders, mention?.query]);
  const pickerLength = slashOpen ? commands.length : mentionOpen ? picks.length : 0;

  // A new query starts the highlight from the top.
  useEffect(() => { setActive(0); }, [slash?.query, mention?.query, slashOpen, mentionOpen]);

  const syncTokens = (el: HTMLTextAreaElement) => {
    const cursor = el.selectionStart ?? el.value.length;
    // Only a plain caret, not a selection, is typing a token.
    if (cursor !== el.selectionEnd) {
      setSlash(null);
      setMention(null);
      return;
    }
    const nextSlash = slashTokenAt(el.value, cursor);
    setSlash(nextSlash);
    setMention(nextSlash ? null : mentionTokenAt(el.value, cursor, mentionNames(allAgents, allProjects), phrases));
  };

  // A pick moves the caret past what it wrote, once the new text is in the field.
  useLayoutEffect(() => {
    const el = field.current;
    if (!el || caretAfter.current == null) return;
    el.setSelectionRange(caretAfter.current, caretAfter.current);
    caretAfter.current = null;
  }, [text]);

  const closePickers = () => {
    setSlash(null);
    setMention(null);
  };

  const runBuiltin = async (command: ComposerCommand) => {
    if (command.name !== 'clear') return;
    setSending(true);
    const ok = await attempt(() => api.newSession(agent.id));
    setSending(false);
    if (ok) {
      setText('');
      drafts.delete(agent.id);
    }
  };

  const pickCommand = (command: ComposerCommand) => {
    if (!slash) return;
    closePickers();
    // PodCode's own commands run as the whole message, the moment you pick one.
    if (command.scope === 'podcode' && text.trim() === text.slice(slash.start, slash.end) && !images.images.length) {
      void runBuiltin(command);
      return;
    }
    const next = replaceToken(text, slash, '/', command.name);
    caretAfter.current = next.caret;
    setText(next.text);
  };

  const pickMention = (pick: MentionPick) => {
    if (!mention) return;
    closePickers();
    hints.add(pick, mention.start);
    const next = applyMention(text, mention, pick);
    caretAfter.current = next.caret;
    setText(next.text);
  };

  /** Arrow keys move through an open picker, Tab and Enter pick, Escape closes it. True when it took the key. */
  const pickerKey = (e: KeyboardEvent<HTMLTextAreaElement>): boolean => {
    if (!slashOpen && !mentionOpen) return false;
    const move = (step: number) => {
      e.preventDefault();
      if (pickerLength) setActive(index => (index + step + pickerLength) % pickerLength);
      return true;
    };
    const pick = () => {
      if (slashOpen && commands[active]) pickCommand(commands[active]);
      else if (mentionOpen && picks[active]) pickMention(picks[active]);
      else return false;
      e.preventDefault();
      return true;
    };
    if (e.key === 'ArrowDown') return move(1);
    if (e.key === 'ArrowUp') return move(-1);
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      closePickers();
      return true;
    }
    if (e.key === 'Tab' && !e.shiftKey) {
      e.preventDefault();
      pick();
      return true;
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      if (pick()) return true;
      closePickers();
    }
    return false;
  };

  const send = () => {
    const value = text.trim();
    const builtin = images.images.length ? undefined : builtinCommand(value);
    if (builtin) {
      if (!sending) void runBuiltin(builtin);
      return;
    }
    // Images still uploading would be left behind, so Send waits for them.
    if (!canSend) return;
    // It shows in the transcript at once and goes in the background, in order (ACH-228, ACH-D190);
    // the box is free for the next one straight away.
    const mentionHints = hints.for(value);
    sendToAgent(agent.id, { text: value, ...(images.ready.length ? { images: images.ready } : {}), ...(mentionHints.length ? { mentionHints } : {}) });
    setText('');
    drafts.delete(agent.id);
    images.clear();
    hints.clear();
  };

  // Drops: only images attach; anything else gets a note instead of silently vanishing.
  const dragHasFiles = (data: DataTransfer | null) => Array.from(data?.types ?? []).includes('Files');
  const onDrop = (e: DragEvent<HTMLDivElement>) => {
    if (!dragHasFiles(e.dataTransfer)) return;
    e.preventDefault();
    setDragging(false);
    const files = imageFiles(e.dataTransfer);
    if (files.length) images.add(files);
    else images.setNotice('Only images can be attached: PNG, JPEG, GIF or WebP.');
    field.current?.focus();
  };

  const contextShare = contextPercent(agent.context);
  const fresh = agent.engine === 'claude' && !agent.sessionId && !agent.context;
  const where = agent.worktree?.cwd ?? project?.path ?? (agent.projectIds === null ? noProjectFolder(agent.home) : '');
  // An agent on several projects starts here and also works on these, in place.
  const also = (agent.projectIds ?? []).slice(1).flatMap(id => (allProjects ?? []).filter(p => p.id === id).map(p => p.name));
  // Where it works, in a word: its project's name, or its own workspace when it has no project.
  const local = where ? project?.name ?? (agent.projectIds === null ? 'Own workspace' : '') : '';
  // On a paired machine its project is that Mac's, so the word names the Mac too; the path is the tooltip.
  const place = machine ? `${local || project?.name || 'Its workspace'} on ${friendlyMachineName(machine.name)}` : local;
  const placeTitle = machine && where ? `${where} on ${friendlyMachineName(machine.name)}` : where;
  return (
    <div data-composer className="@container/composer relative mx-auto w-full max-w-3xl shrink-0 p-1.5 pt-0">
      {question ? <div className="px-1.5 pb-1.5"><QuestionPrompt approval={question} /></div> : null}
      <div
        data-composer-box
        className="relative z-10 rounded-[14px] border border-content/10"
        onDragOver={(e) => {
          if (!dragHasFiles(e.dataTransfer)) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = 'copy';
          setDragging(true);
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false);
        }}
        onDrop={onDrop}
      >
        {slashOpen ? (
          <div className="absolute inset-x-0 bottom-full z-30 mb-1">
            <CommandPicker commands={commands} query={slash?.query ?? ''} active={active} loading={agentCommands.loading} onActive={setActive} onPick={pickCommand} />
          </div>
        ) : mentionOpen ? (
          <div className="absolute inset-x-0 bottom-full z-30 mb-1">
            <MentionPicker
              picks={picks}
              query={mention?.query ?? ''}
              active={active}
              loading={agentFiles.loading}
              truncated={agentFiles.value?.truncated}
              onActive={setActive}
              onPick={pickMention}
            />
          </div>
        ) : null}
        {dragging ? (
          <div className="pointer-events-none absolute inset-0 z-20 grid place-items-center rounded-[inherit] bg-accent/8 font-sans text-[12px] text-content/70">
            Drop images to attach
          </div>
        ) : null}
        {images.images.length ? (
          <div className="flex flex-wrap gap-1.5 px-3 pt-3">
            {images.images.map(image => (
              <AttachmentChip
                key={image.key}
                name={image.name}
                preview={image.preview}
                uploading={!image.attachment && !image.error}
                error={image.error}
                onRemove={() => { images.remove(image.key); field.current?.focus(); }}
              />
            ))}
          </div>
        ) : null}
        <AttachFailures failed={images.failed} onRetry={images.retry} onRemove={key => { images.remove(key); field.current?.focus(); }} />
        {images.error ? <p role="alert" className="px-3 pt-2 font-sans text-xs text-danger">{images.error}</p> : null}
        <textarea
          data-draft // a composer: its text is a draft, kept across a reload (web/draftStore.ts)
          ref={field}
          value={text}
          rows={2}
          aria-label={`Message ${agent.name}`}
          // Nothing to send, and not just now: Enter here may answer a waiting approval instead (Transcript's ApprovalRow).
          data-idle={idle ? '' : undefined}
          aria-autocomplete="list"
          aria-expanded={slashOpen || mentionOpen}
          onChange={(e) => {
            setText(e.target.value);
            syncTokens(e.target);
          }}
          onSelect={(e) => syncTokens(e.currentTarget)}
          onBlur={closePickers}
          onPaste={(e) => {
            // Plain text pastes as usual; a screenshot or copied image becomes an attachment.
            const files = pastedImages(e.clipboardData);
            if (!files.length) return;
            e.preventDefault();
            images.add(files);
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (pickerKey(e)) return;
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              send();
            }
          }}
          placeholder={atLimit ?? (busy ? `Queue a message for ${agent.name}…` : `Ask ${agent.name}… @ for files, / for commands`)}
          className="scrollbar-none relative min-h-16 max-h-40 w-full resize-none overflow-x-hidden whitespace-pre-wrap wrap-break-word bg-transparent px-3 pb-1.5 pt-3.5 font-sans text-sm leading-5.5 text-content outline-none placeholder:text-content/40"
        />
        <div data-composer-toolbar className="flex items-center gap-1 px-2 pb-2.5">
          <ToolButton label="Attach images (or paste one)" disabled={images.images.length >= MAX_IMAGES} onClick={() => picker.current?.click()}>
            <ImagePlus className="size-3.5" strokeWidth={1.5} />
          </ToolButton>
          <input
            ref={picker}
            type="file"
            accept="image/png,image/jpeg,image/gif,image/webp"
            multiple
            hidden
            onChange={(e) => {
              images.add(Array.from(e.target.files ?? []));
              // Cleared so choosing the same file again still fires a change.
              e.target.value = '';
              field.current?.focus();
            }}
          />
          <div ref={moreRef} className="relative shrink-0">
            <ToolButton label="Session actions" active={moreOpen} onClick={() => setMoreOpen(v => !v)}>
              <MoreHorizontal className="size-3.5" strokeWidth={1.5} />
            </ToolButton>
            {moreOpen ? (
              <Popover anchor={moreRef} side="top" align="start" width={250} onDismiss={() => setMoreOpen(false)} className="p-1.5">
                <MenuLabel>Session</MenuLabel>
                <MenuRow icon={RotateCcw} title="New session" hint="Clear the conversation context. Or type /clear." disabled={busy} onSelect={() => { setMoreOpen(false); void attempt(() => api.newSession(agent.id)); }} />
                <MenuRow icon={Settings} title="Agent settings" hint="Name, role and instructions." onSelect={() => { setMoreOpen(false); onSettings(); }} />
              </Popover>
            ) : null}
          </div>
          {/* The pickers never shrink: their own labels fold away as the composer narrows (see each trigger). */}
          <div className="composer-toolbar ml-1.5 flex shrink-0 items-center gap-1">
            <ModelPicker agent={agent} models={models} allModels={allModels} engines={engines} onChange={(change) => void patch(agent, change)} onClose={() => field.current?.focus()} />
            {/* The SuperAgent never edits, so its access is fixed at read-only. */}
            {agent.role === 'super' || !editable ? null : <AccessPicker value={agent.autonomy} busy={busy} onChange={(autonomy) => void patch(agent, { autonomy })} onClose={() => field.current?.focus()} />}
          </div>
          {/*
            The key hints, while there is something to send and room to say it. They are whole or not
            there: the slot is one line high and wraps, so hints that do not fit go to a second line,
            which is never drawn. The first, empty item is what lets them wrap.
          */}
          <div data-composer-extras className="flex h-6.5 min-w-0 flex-1 flex-wrap items-center justify-end overflow-hidden font-sans">
            <span aria-hidden className="h-6.5 w-px shrink-0" />
            {text.trim() ? (
              <span aria-hidden className="flex h-6.5 shrink-0 items-center gap-2.5 pr-1.5 text-[11px] text-content/35">
                <span className="flex items-center gap-1"><Kbd spec="Enter" />{busy ? 'queue' : 'send'}</span>
                <span className="flex items-center gap-1"><Kbd spec="Shift+Enter" />new line</span>
              </span>
            ) : null}
          </div>
          <ComposerAction busy={busy} hasValue={canSend} stopConversationCount={stopConversationCount} onSend={send} onStop={() => void attempt(() => api.stop(agent.id))} />
        </div>
      </div>
      {/* The line under the box: where it works, in a word, and how full its context is, said once. */}
      <div data-composer-workspace-bar className="flex min-w-0 items-center gap-2.5 pl-[15px] pr-[15px] pt-2 font-sans text-[11.5px] text-content/40">
        {/* The folder's word stays; the branch needs 7rem to be worth showing, and wraps out of sight with less. */}
        <span data-composer-where className="flex h-[18px] min-w-0 flex-1 flex-wrap items-center gap-x-2.5 overflow-hidden">
          {place ? (
            // A word, not a path (ACH-D119): the project's name, or "Own workspace". The path is the tooltip.
            <span data-composer-folder className="flex h-[18px] min-w-0 max-w-full items-center gap-1.5" title={placeTitle}>
              <Folder className="size-3.5 shrink-0" strokeWidth={1.75} />
              <span className="min-w-0 truncate">{place}{also.length ? <span className="text-content/35"> · also {also.join(', ')}</span> : null}</span>
            </span>
          ) : null}
          {agent.worktree ? (
            <span data-composer-branch className="flex h-[18px] min-w-0 max-w-max flex-[1_1_7rem] items-center gap-1.5" title={`Branch ${agent.worktree.branch}, from ${agent.worktree.base}`}>
              <GitBranch className="size-3.5 shrink-0" strokeWidth={1.75} />
              <span className="min-w-0 truncate">{agent.worktree.branch}</span>
            </span>
          ) : null}
        </span>
        <span className="flex shrink-0 items-center gap-2.5">
          {/* At the very narrowest, what is queued gives way so the folder's word stays whole. */}
          {agent.queued > 0 ? <span data-composer-queued className="shrink-0 whitespace-nowrap tabular-nums @max-xs/composer:hidden">{agent.queued} queued</span> : null}
          {/* The context is said once: the number with its ring. Only Claude reports it; a fresh Claude session shows a bare ring. */}
          {contextShare !== null || fresh ? (
            <span data-composer-context className="flex shrink-0 items-center gap-1.5 tabular-nums text-content/45">
              {contextShare !== null ? <span>{contextShare}%</span> : null}
              <ContextMeter usage={agent.context} empty={fresh} />
            </span>
          ) : null}
        </span>
      </div>
    </div>
  );
}
