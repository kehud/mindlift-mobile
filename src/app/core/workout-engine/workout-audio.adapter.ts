import { inject, Injectable, InjectionToken, OnDestroy } from '@angular/core';
import { Capacitor, type PluginListenerHandle } from '@capacitor/core';

import type {
  WorkoutAudio,
  WorkoutCue,
} from './models/workout-timeline.models';
import { CoachingAudioSession } from './coaching-audio-session';

export const WORKOUT_AUDIO_ELEMENT_FACTORY = new InjectionToken<() => HTMLAudioElement>(
  'WORKOUT_AUDIO_ELEMENT_FACTORY',
  { providedIn: 'root', factory: () => () => new Audio() },
);

@Injectable({
  providedIn: 'root',
})
export class WorkoutAudioAdapter implements OnDestroy {
  private readonly createAudio = inject(WORKOUT_AUDIO_ELEMENT_FACTORY);
  private readonly useNativeAudio = Capacitor.getPlatform() === 'ios';
  private readonly presentedAudio = new Set<string>();
  private readonly nativeEndedListener: Promise<PluginListenerHandle | null> | null = null;
  private readonly nativeErrorListener: Promise<PluginListenerHandle | null> | null = null;
  private activeAudio: HTMLAudioElement | null = null;
  private activeNativeSourceUrl: string | null = null;
  private onFinished?: () => void;
  private paused = false;
  private playAttempt = 0;

  constructor() {
    if (this.useNativeAudio) {
      this.nativeEndedListener = CoachingAudioSession.addListener('ended', (event) => {
        this.handleNativeCompletion(event.sourceUrl);
      }).catch((error: unknown) => {
        console.error('Failed to register native coaching audio ended listener.', error);
        return null;
      });
      this.nativeErrorListener = CoachingAudioSession.addListener('error', (event) => {
        console.error('Native coaching audio failed.', event.message ?? event);
        this.handleNativeCompletion(event.sourceUrl);
      }).catch((error: unknown) => {
        console.error('Failed to register native coaching audio error listener.', error);
        return null;
      });
    }
  }

  handlePresentedCue(cue: WorkoutCue, audio?: WorkoutAudio, onFinished?: () => void): void {
    if (!cue.audioId || !audio?.sourceUrl || cue.audioId !== audio.id) {
      onFinished?.();
      return;
    }

    const presentationKey = JSON.stringify([cue.id, audio.id]);

    if (this.presentedAudio.has(presentationKey)) {
      onFinished?.();
      return;
    }

    this.presentedAudio.add(presentationKey);
    this.stop();
    this.onFinished = onFinished;

    if (this.useNativeAudio) {
      this.activeNativeSourceUrl = audio.sourceUrl;

      if (!this.paused) {
        if (!onFinished) {
          this.playNative(audio.sourceUrl);
          return;
        }
        const sourceUrl = audio.sourceUrl;
        const attempt = this.playAttempt;
        void Promise.all([this.nativeEndedListener, this.nativeErrorListener]).then(listeners => {
          if (this.playAttempt !== attempt || this.activeNativeSourceUrl !== sourceUrl) {
            return;
          }
          if (listeners.some(listener => !listener)) {
            this.finishPlayback();
            return;
          }
          this.playNative(sourceUrl);
        });
      }

      return;
    }

    const element = this.createAudio();
    this.activeAudio = element;
    element.onended = element.onerror = () => {
      if (this.activeAudio === element) {
        this.finishPlayback();
      }
    };

    element.src = audio.sourceUrl;
    if (!this.paused) {
      this.play(element);
    }
  }

  pause(): void {
    if (this.paused) {
      return;
    }

    this.paused = true;
    // Ignore rejection of a pending play interrupted by this pause.
    this.playAttempt += 1;
    this.activeAudio?.pause();

    if (this.activeNativeSourceUrl) {
      void this.pauseNative();
    }
  }

  resume(): void {
    if (!this.paused) {
      return;
    }

    this.paused = false;

    if (this.activeNativeSourceUrl) {
      this.resumeNative();
      return;
    }

    if (this.activeAudio) {
      this.play(this.activeAudio);
    }
  }

  private finishPlayback(): void {
    const notify = this.onFinished;
    this.stop();
    notify?.();
  }

  stop(): void {
    this.onFinished = undefined;
    const element = this.activeAudio;
    this.activeAudio = null;
    const nativeSourceUrl = this.activeNativeSourceUrl;
    this.activeNativeSourceUrl = null;
    this.playAttempt += 1;

    if (element) {
      element.onended = null;
      element.onerror = null;
      element.pause();
      element.removeAttribute('src');
      element.load();
    }

    if (nativeSourceUrl) {
      void this.stopNative();
    }
  }

  reset(): void {
    this.stop();
    this.presentedAudio.clear();
    this.paused = false;
  }

  ngOnDestroy(): void {
    this.reset();
    void this.nativeEndedListener?.then((listener) => listener?.remove());
    void this.nativeErrorListener?.then((listener) => listener?.remove());
  }

  private play(element: HTMLAudioElement): void {
    const attempt = ++this.playAttempt;
    const handleFailure = () => {
      // An old rejection must not stop a replacement clip or a later resume.
      if (this.activeAudio === element && this.playAttempt === attempt) {
        this.finishPlayback();
      }
    };

    if (this.activeAudio !== element || this.playAttempt !== attempt || this.paused) {
      return;
    }

    try {
      void element.play().catch(handleFailure);
    } catch {
      handleFailure();
    }
  }

  private playNative(sourceUrl: string): void {
    const attempt = ++this.playAttempt;

    void CoachingAudioSession.play({ sourceUrl }).catch((error: unknown) => {
      console.error('Failed to start native coaching audio.', error);

      if (this.activeNativeSourceUrl === sourceUrl && this.playAttempt === attempt) {
        this.handleNativeCompletion(sourceUrl);
      }
    });
  }

  private pauseNative(): void {
    void CoachingAudioSession.pause().catch((error: unknown) => {
      console.error('Failed to pause native coaching audio.', error);
    });
  }

  private resumeNative(): void {
    const sourceUrl = this.activeNativeSourceUrl;

    if (!sourceUrl) {
      return;
    }

    const attempt = ++this.playAttempt;

    void CoachingAudioSession.resume().catch((error: unknown) => {
      console.error('Failed to resume native coaching audio.', error);

      if (this.activeNativeSourceUrl === sourceUrl && this.playAttempt === attempt) {
        this.handleNativeCompletion(sourceUrl);
      }
    });
  }

  private stopNative(): void {
    void CoachingAudioSession.stop().catch((error: unknown) => {
      console.error('Failed to stop native coaching audio.', error);
    });
  }

  private handleNativeCompletion(sourceUrl: string | undefined): void {
    if (!this.activeNativeSourceUrl || (sourceUrl && this.activeNativeSourceUrl !== sourceUrl)) {
      return;
    }

    this.activeNativeSourceUrl = null;
    this.finishPlayback();
  }
}
