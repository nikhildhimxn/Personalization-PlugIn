import test from 'node:test';
import assert from 'node:assert/strict';

test('createQuestionnaireController enforces single settlement between submit and cancel', async () => {
  // Import compiled ESM bundle emitted by scripts/build-tui.mjs.
  const tuiModuleUrl = new URL('../../dist/tui.js', import.meta.url).href;
  const { createQuestionnaireController } = (await import(tuiModuleUrl)) as {
    createQuestionnaireController: (
      context: unknown,
      form: unknown,
      location?: unknown,
      onSettled?: () => void,
    ) => {
      values: Record<string, string>;
      setValue: (key: string, value: string) => void;
      submit: () => Promise<void>;
      cancel: () => Promise<void>;
      isSettled: () => boolean;
    };
  };

  const replies: Array<Record<string, unknown>> = [];
  const cancels: Array<Record<string, unknown>> = [];
  let clearCalls = 0;
  let settledCount = 0;

  let controllerRef: { cancel: () => Promise<void> } | null = null;
  const mockContext = {
    ui: {
      dialog: {
        clear() {
          clearCalls++;
          // Simulate dialog onClose triggering cancel after submit clears dialog.
          void controllerRef?.cancel();
        },
      },
    },
    data: {
      session: {
        form: {
          async reply(payload: Record<string, unknown>) {
            replies.push(payload);
          },
          async cancel(payload: Record<string, unknown>) {
            cancels.push(payload);
          },
        },
      },
    },
  };

  const form = {
    id: 'frm-1',
    sessionID: 'sess-1',
    title: 'Setup',
    fields: [
      { key: 'language', type: 'string', default: 'en' },
      { key: 'tone', type: 'string', default: 'professional' },
    ],
  };

  const controller = createQuestionnaireController(
    mockContext,
    form,
    undefined,
    () => {
      settledCount++;
    },
  );
  controllerRef = controller;

  assert.equal(controller.values.language, 'en');
  controller.setValue('language', 'es');
  await controller.submit();
  await controller.cancel();

  assert.equal(controller.isSettled(), true);
  assert.equal(settledCount, 1);
  assert.equal(clearCalls, 1);
  assert.equal(replies.length, 1);
  assert.equal(cancels.length, 0);
  assert.deepEqual(replies[0].answer, { language: 'es', tone: 'professional' });
});

test('createQuestionnaireController cancel() settles once and blocks subsequent submit()', async () => {
  const tuiModuleUrl = new URL('../../dist/tui.js', import.meta.url).href;
  const { createQuestionnaireController } = (await import(tuiModuleUrl)) as {
    createQuestionnaireController: (
      context: unknown,
      form: unknown,
      location?: unknown,
      onSettled?: () => void,
    ) => {
      submit: () => Promise<void>;
      cancel: () => Promise<void>;
      isSettled: () => boolean;
    };
  };

  const replies: Array<Record<string, unknown>> = [];
  const cancels: Array<Record<string, unknown>> = [];
  let clearCalls = 0;

  const mockContext = {
    ui: { dialog: { clear() { clearCalls++; } } },
    data: {
      session: {
        form: {
          async reply(payload: Record<string, unknown>) { replies.push(payload); },
          async cancel(payload: Record<string, unknown>) { cancels.push(payload); },
        },
      },
    },
  };

  const controller = createQuestionnaireController(mockContext, {
    id: 'frm-cancel',
    sessionID: 'sess-1',
    title: 'Setup',
    fields: [{ key: 'language', type: 'string', default: 'en' }],
  });

  await controller.cancel();
  await controller.submit();

  assert.equal(controller.isSettled(), true);
  assert.equal(clearCalls, 1);
  assert.equal(cancels.length, 1);
  assert.equal(replies.length, 0);
});

test('TUI plugin setup listens for form.created, filters by purpose, deduplicates active forms, and handles close/cleanup', async () => {
  const tuiModuleUrl = new URL('../../dist/tui.js', import.meta.url).href;
  const mod = (await import(tuiModuleUrl)) as {
    default: {
      id: string;
      setup: (context: unknown) => () => void;
    };
  };

  const handlers = new Map<string, (event: unknown) => void>();
  let unsubscribed = false;
  const setCalls: Array<unknown> = [];
  const showCalls: Array<{ render: () => unknown; onClose: () => void }> = [];
  const cancelledPayloads: Array<unknown> = [];
  let clearCalls = 0;

  const mockTuiContext = {
    ui: {
      dialog: {
        set(opts: unknown) { setCalls.push(opts); },
        show(render: () => unknown, onClose: () => void) {
          showCalls.push({ render, onClose });
        },
        clear() { clearCalls++; },
      },
    },
    data: {
      on(eventName: string, fn: (event: unknown) => void) {
        handlers.set(eventName, fn);
        return () => {
          unsubscribed = true;
          handlers.delete(eventName);
        };
      },
      session: {
        form: {
          async reply() {},
          async cancel(payload: unknown) { cancelledPayloads.push(payload); },
        },
      },
    },
  };

  assert.equal(mod.default.id, 'developer-personalization');
  const cleanup = mod.default.setup(mockTuiContext);
  const onFormCreated = handlers.get('form.created');
  assert.ok(onFormCreated);

  // Unrelated form purpose is ignored.
  onFormCreated({
    data: { form: { id: 'other-1', sessionID: 's1', title: 'Other', metadata: { purpose: 'other' }, fields: [] } },
  });
  assert.equal(showCalls.length, 0);

  // Matching onboarding form opens dialog.
  const onboardingEvent = {
    data: {
      form: {
        id: 'dp-form-1',
        sessionID: 's1',
        title: 'Setup',
        metadata: { purpose: 'developer-personalization-setup' },
        fields: [{ key: 'language', type: 'string', default: 'en' }],
      },
    },
  };
  onFormCreated(onboardingEvent);
  assert.equal(setCalls.length, 1);
  assert.equal(showCalls.length, 1);

  // Duplicate form.created while active is ignored.
  onFormCreated(onboardingEvent);
  assert.equal(showCalls.length, 1);

  // Closing the dialog triggers cancel and clears activeForms so it can reopen later.
  showCalls[0].onClose();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(clearCalls, 1);
  assert.equal(cancelledPayloads.length, 1);

  onFormCreated(onboardingEvent);
  assert.equal(showCalls.length, 2);

  cleanup();
  assert.equal(unsubscribed, true);
});
