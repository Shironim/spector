import type { ComparisonDiff, PickedElementInfo, PinQueueSummary } from '../utils/types.js';
import { TOKEN_BUDGETS } from '../utils/constants.js';
import { computeComparisonDiff } from '../analyzers/design-blueprint.js';

const MAX_QUEUE_SCREENSHOT_BYTES = 12 * 1024 * 1024;

function stripScreenshot(pin: PickedElementInfo): PickedElementInfo {
  if (pin.screenshotBase64 === undefined) return pin;
  const { screenshotBase64: _image, ...rest } = pin;
  return rest;
}

export class PinStore {
  private queue: PickedElementInfo[] = [];
  private verificationBaseline: PickedElementInfo[] = [];
  private sequence = 0;

  public nextId(): string {
    return `pin-${++this.sequence}`;
  }

  public isEmpty(): boolean {
    return this.queue.length === 0;
  }

  public getQueueSummary(currentTargetId?: string): PinQueueSummary {
    const total = this.queue.length;
    if (!currentTargetId || total === 0) {
      return {
        total,
        currentTab: total,
        otherTabs: 0,
        maxPins: TOKEN_BUDGETS.MAX_PIN_QUEUE
      };
    }
    let currentTab = 0;
    let otherTabs = 0;
    for (const pin of this.queue) {
      if (!pin.targetId || pin.targetId === currentTargetId) {
        currentTab++;
      } else {
        otherTabs++;
      }
    }
    return {
      total,
      currentTab,
      otherTabs,
      maxPins: TOKEN_BUDGETS.MAX_PIN_QUEUE
    };
  }

  public add(pin: PickedElementInfo): void {
    pin = structuredClone({ ...pin, id: pin.id ?? this.nextId() });
    const role = pin.role || 'single';
    if (role === 'single') {
      this.queue = [pin];
      return;
    }

    if (role === 'target' || role === 'reference') {
      // Keep A/B pairing unambiguous by replacing only the matching slot and any prior single pick.
      this.queue = this.queue.filter(p => p.role !== role && p.role !== 'single');
      this.queue.push(pin);
    } else {
      // Multi-pin append: preserve existing pins (including a prior 'single' pin from another tab).
      this.queue.push(pin);
    }

    if (this.queue.length > TOKEN_BUDGETS.MAX_PIN_QUEUE) {
      this.queue.shift();
    }

    let totalScreenshotBytes = 0;
    for (const item of this.queue) {
      if (item.screenshotBase64) totalScreenshotBytes += item.screenshotBase64.length;
    }
    if (totalScreenshotBytes > MAX_QUEUE_SCREENSHOT_BYTES) {
      for (const item of this.queue) {
        if (totalScreenshotBytes <= MAX_QUEUE_SCREENSHOT_BYTES) break;
        if (item.screenshotBase64) {
          totalScreenshotBytes -= item.screenshotBase64.length;
          delete item.screenshotBase64;
        }
      }
    }
  }

  public getPins(clearAfterRead = false, includeScreenshot = true): { pins: PickedElementInfo[]; comparison?: ComparisonDiff } | null {
    if (this.queue.length === 0) return null;

    const view = includeScreenshot ? this.queue : this.queue.map(({ screenshotBase64: _image, ...pin }) => pin);
    const pins = structuredClone(view);
    const comparison = this.buildComparison(pins);

    if (clearAfterRead) {
      this.verificationBaseline = structuredClone(this.queue.map(stripScreenshot));
      this.queue = [];
    }

    return {
      pins,
      ...(comparison ? { comparison } : {})
    };
  }

  public buildComparison(pins: PickedElementInfo[] = this.queue): ComparisonDiff | undefined {
    const targetPin = pins.find(p => p.role === 'target');
    const refPin = pins.find(p => p.role === 'reference');
    return targetPin && refPin ? computeComparisonDiff(targetPin, refPin) : undefined;
  }

  public clear(options: { includeBaseline?: boolean } = {}): number {
    const count = this.queue.length;
    this.queue = [];
    if (options.includeBaseline) {
      this.verificationBaseline = [];
    }
    return count;
  }

  public consume(pins: PickedElementInfo[]): void {
    const ids = new Set(pins.map(pin => pin.id));
    const matched = this.queue.filter(pin => ids.has(pin.id));
    if (matched.length > 0) {
      this.verificationBaseline = structuredClone(matched.map(stripScreenshot));
    }
    this.queue = this.queue.filter(pin => !ids.has(pin.id));
  }

  public findForVerify(pinId?: string): PickedElementInfo | undefined {
    const pickFrom = (source: PickedElementInfo[]): PickedElementInfo | undefined => {
      if (pinId) {
        const exact = source.find(p => p.id === pinId);
        return exact ? structuredClone(exact) : undefined;
      }
      const candidates = source.filter(p => p.selector && p.pinMode !== 'region');
      if (candidates.length === 0) return undefined;
      const preferred =
        candidates.find(p => p.role === 'target') ??
        candidates.find(p => p.role === 'single') ??
        candidates[candidates.length - 1];
      return structuredClone(preferred);
    };

    return pickFrom(this.queue) ?? pickFrom(this.verificationBaseline);
  }

  public listForVerify(): PickedElementInfo[] {
    const active = this.queue.filter(p => p.selector && p.pinMode !== 'region');
    if (active.length > 0) {
      return structuredClone(active);
    }
    return structuredClone(this.verificationBaseline.filter(p => p.selector && p.pinMode !== 'region'));
  }
}
