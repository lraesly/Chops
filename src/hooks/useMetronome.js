import { useState, useRef, useCallback, useEffect } from 'react';

const LOOKAHEAD = 0.1; // s; clicks are queued this far ahead so timer jitter can't move them
const START_DELAY = 0.05; // s; room to queue the first click exactly too

export function useMetronome() {
  const [bpm, setBpm] = useState(120);
  const [isPlaying, setIsPlaying] = useState(false);
  const audioContextRef = useRef(null);
  const nextNoteTimeRef = useRef(0);
  const timerIdRef = useRef(null);
  const isPlayingRef = useRef(false); // Track playing state for device change handler
  const pendingRef = useRef([]); // Queued clicks: { time, gain, timeout }
  const beatListenersRef = useRef(new Set()); // Called on every click, so others can count along
  const schedulerRef = useRef(null); // Track current scheduler for device change handler

  // Create or recreate the AudioContext
  const ensureAudioContext = useCallback(() => {
    if (audioContextRef.current) {
      // Remove old listener and close
      audioContextRef.current.onstatechange = null;
      try {
        audioContextRef.current.close();
      } catch {
        // Ignore errors when closing
      }
    }
    const ctx = new (window.AudioContext || window.webkitAudioContext)();
    // Auto-resume if the OS/WebView suspends the context while we're playing
    ctx.onstatechange = () => {
      if (ctx.state === 'suspended' && isPlayingRef.current) {
        ctx.resume();
      }
    };
    audioContextRef.current = ctx;
    return ctx;
  }, []);

  // Queues a click at an exact time on the audio clock, and tells listeners when it sounds
  const queueClick = useCallback((ctx, time) => {
    const oscillator = ctx.createOscillator();
    const gain = ctx.createGain();

    oscillator.connect(gain);
    gain.connect(ctx.destination);

    oscillator.frequency.value = 1000;
    oscillator.type = 'sine';

    gain.gain.setValueAtTime(0.5, time);
    gain.gain.exponentialRampToValueAtTime(0.001, time + 0.1);

    oscillator.start(time);
    oscillator.stop(time + 0.1);

    const timeout = setTimeout(() => {
      beatListenersRef.current.forEach((listener) => listener());
    }, Math.max(0, (time - ctx.currentTime) * 1000));
    pendingRef.current = pendingRef.current.filter((click) => click.time > ctx.currentTime);
    pendingRef.current.push({ time, gain, timeout });
  }, []);

  // Drops clicks that are queued but haven't sounded, so stopping is immediate
  const clearQueuedClicks = useCallback(() => {
    const now = audioContextRef.current?.currentTime ?? 0;
    pendingRef.current.forEach(({ time, gain, timeout }) => {
      if (time <= now) return;
      clearTimeout(timeout);
      gain.disconnect();
    });
    pendingRef.current = [];
  }, []);

  const scheduler = useCallback(() => {
    if (!audioContextRef.current) return;

    if (audioContextRef.current.state === 'closed') {
      ensureAudioContext();
      nextNoteTimeRef.current = audioContextRef.current.currentTime + START_DELAY;
    }
    const ctx = audioContextRef.current;

    // Resume if suspended (OS/WebView can suspend AudioContext at any time)
    if (ctx.state === 'suspended') {
      ctx.resume();
    }

    const secondsPerBeat = 60.0 / bpm;

    // After a long stall, skip the missed beats rather than playing them all at once
    const missed = Math.floor((ctx.currentTime - nextNoteTimeRef.current) / secondsPerBeat);
    if (missed > 0) nextNoteTimeRef.current += missed * secondsPerBeat;

    while (nextNoteTimeRef.current < ctx.currentTime + LOOKAHEAD) {
      queueClick(ctx, Math.max(nextNoteTimeRef.current, ctx.currentTime));
      nextNoteTimeRef.current += secondsPerBeat;
    }

    timerIdRef.current = setTimeout(scheduler, 25);
  }, [bpm, queueClick, ensureAudioContext]);

  // Keep schedulerRef updated so device change handler always uses latest scheduler
  schedulerRef.current = scheduler;

  const start = useCallback(() => {
    if (!audioContextRef.current) {
      ensureAudioContext();
    }

    // Recreate context if it was closed
    if (audioContextRef.current.state === 'closed') {
      ensureAudioContext();
    }

    if (audioContextRef.current.state === 'suspended') {
      audioContextRef.current.resume();
    }

    nextNoteTimeRef.current = audioContextRef.current.currentTime + START_DELAY;
    scheduler();
    setIsPlaying(true);
    isPlayingRef.current = true;
  }, [scheduler, ensureAudioContext]);

  const stop = useCallback(() => {
    if (timerIdRef.current) {
      clearTimeout(timerIdRef.current);
      timerIdRef.current = null;
    }
    clearQueuedClicks();
    setIsPlaying(false);
    isPlayingRef.current = false;
  }, [clearQueuedClicks]);

  const toggle = useCallback(() => {
    if (isPlaying) {
      stop();
    } else {
      start();
    }
  }, [isPlaying, start, stop]);

  // Calls the listener on every click; returns a function that unsubscribes it
  const onBeat = useCallback((listener) => {
    const listeners = beatListenersRef.current;
    listeners.add(listener);
    return () => listeners.delete(listener);
  }, []);

  // Handle audio device changes and app visibility changes
  useEffect(() => {
    const handleDeviceChange = () => {
      if (isPlayingRef.current) {
        // Stop current playback
        if (timerIdRef.current) {
          clearTimeout(timerIdRef.current);
          timerIdRef.current = null;
        }
        clearQueuedClicks();
        // Recreate audio context for new device
        ensureAudioContext();
        // Resume playback with new context
        if (audioContextRef.current.state === 'suspended') {
          audioContextRef.current.resume();
        }
        nextNoteTimeRef.current = audioContextRef.current.currentTime + START_DELAY;
        schedulerRef.current();
      }
    };

    // When app regains focus, ensure AudioContext is running
    const handleVisibilityChange = () => {
      if (!document.hidden && isPlayingRef.current && audioContextRef.current) {
        if (audioContextRef.current.state === 'suspended') {
          audioContextRef.current.resume();
        }
        // If context was closed/interrupted, restart playback entirely
        if (audioContextRef.current.state === 'closed') {
          clearQueuedClicks();
          ensureAudioContext();
          if (timerIdRef.current) {
            clearTimeout(timerIdRef.current);
            timerIdRef.current = null;
          }
          nextNoteTimeRef.current = audioContextRef.current.currentTime + START_DELAY;
          schedulerRef.current();
        }
      }
    };

    if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) {
      navigator.mediaDevices.addEventListener('devicechange', handleDeviceChange);
    }
    document.addEventListener('visibilitychange', handleVisibilityChange);

    return () => {
      if (timerIdRef.current) {
        clearTimeout(timerIdRef.current);
      }
      clearQueuedClicks();
      if (audioContextRef.current) {
        audioContextRef.current.onstatechange = null;
        try {
          audioContextRef.current.close();
        } catch {
          // Ignore errors when closing
        }
      }
      if (navigator.mediaDevices && navigator.mediaDevices.removeEventListener) {
        navigator.mediaDevices.removeEventListener('devicechange', handleDeviceChange);
      }
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [ensureAudioContext, clearQueuedClicks]);

  // Restart metronome when BPM changes (if currently playing)
  useEffect(() => {
    if (isPlaying) {
      stop();
      start();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bpm]); // Intentionally only depends on bpm - we want to restart only when tempo changes

  return {
    bpm,
    setBpm,
    isPlaying,
    start,
    stop,
    toggle,
    onBeat,
  };
}
