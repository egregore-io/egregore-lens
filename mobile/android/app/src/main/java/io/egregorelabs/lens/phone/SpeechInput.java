package io.egregorelabs.lens.phone;

import android.Manifest;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.speech.RecognitionListener;
import android.speech.RecognizerIntent;
import android.speech.SpeechRecognizer;
import androidx.activity.ComponentActivity;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.webkit.JavaScriptReplyProxy;
import java.util.function.BooleanSupplier;

// One recognizer per utterance. A late Android callback must never target a new page or draft.
final class SpeechInput {
    private final ComponentActivity activity;
    private final Handler timer = new Handler(Looper.getMainLooper());
    private final ActivityResultLauncher<String> permission;
    private boolean resumed, asking;
    private Attempt active;

    SpeechInput(ComponentActivity activity) {
        this.activity = activity;
        permission = activity.registerForActivityResult(new ActivityResultContracts.RequestPermission(), granted -> {
            asking = false;
            if (active == null) return;
            if (!granted) active.finish("error", "not-allowed");
            else if (resumed) active.begin();
        });
    }

    void receive(String raw, JavaScriptReplyProxy reply, BooleanSupplier allowed) {
        SpeechRequest request = SpeechRequest.parse(raw);
        if (request == null || !allowed.getAsBoolean()) return;
        if (!request.action.equals("start")) {
            if (active != null && request.id.equals(active.request.id)) {
                if (request.action.equals("cancel")) active.finish(null, null);
                else active.stop();
            }
            return;
        }
        if (!resumed || asking || active != null) {
            reply.postMessage(request.response("error", resumed ? "busy" : "aborted"));
            return;
        }
        active = new Attempt(request, reply, allowed);
        timer.postDelayed(active.timeout, 75_000);
        if (activity.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
            active.begin();
        } else {
            asking = true;
            try {
                permission.launch(Manifest.permission.RECORD_AUDIO);
            } catch (RuntimeException unavailable) {
                asking = false;
                if (active != null) active.finish("error", "not-allowed");
            }
        }
    }

    void resume() {
        resumed = true;
        if (active != null && !asking && active.recognizer == null) active.begin();
    }

    void pause() {
        resumed = false;
        // Android's own permission dialog pauses the activity before listening starts.
        if (!asking) abort();
    }

    void abort() {
        if (active != null) active.finish("error", "aborted");
    }

    private final class Attempt implements RecognitionListener {
        final SpeechRequest request;
        final JavaScriptReplyProxy reply;
        final BooleanSupplier allowed;
        final Runnable timeout = () -> finish("error", "timeout");
        SpeechRecognizer recognizer;
        boolean stopping;

        Attempt(SpeechRequest request, JavaScriptReplyProxy reply, BooleanSupplier allowed) {
            this.request = request;
            this.reply = reply;
            this.allowed = allowed;
        }

        void begin() {
            if (!resumed || !allowed.getAsBoolean()) {
                finish("error", "aborted");
                return;
            }
            try {
                if (Build.VERSION.SDK_INT >= 31 && SpeechRecognizer.isOnDeviceRecognitionAvailable(activity)) {
                    try {
                        recognizer = SpeechRecognizer.createOnDeviceSpeechRecognizer(activity);
                    } catch (UnsupportedOperationException unavailable) {
                        // Service availability changed: fall back to the system recognizer.
                    }
                }
                if (recognizer == null) recognizer = SpeechRecognizer.createSpeechRecognizer(activity);
                recognizer.setRecognitionListener(this);
                Intent intent = new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH)
                    .putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
                    .putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, true)
                    .putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1);
                if (!request.language.isEmpty()) intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE, request.language);
                recognizer.startListening(intent);
            } catch (SecurityException denied) {
                finish("error", "not-allowed");
            } catch (RuntimeException unavailable) {
                finish("error", "unavailable");
            }
        }

        void stop() {
            if (stopping) return;
            if (recognizer == null) {
                finish("error", "aborted");
                return;
            }
            stopping = true;
            timer.removeCallbacks(timeout);
            timer.postDelayed(timeout, 8_000);
            try {
                recognizer.stopListening();
            } catch (RuntimeException unavailable) {
                finish("error", "unavailable");
            }
        }

        void finish(String type, String value) {
            if (active != this) return;
            active = null;
            timer.removeCallbacks(timeout);
            if (recognizer != null) {
                if (!"final".equals(type)) recognizer.cancel();
                recognizer.destroy();
            }
            if (type != null && allowed.getAsBoolean()) reply.postMessage(request.response(type, value));
        }

        private void transcript(Bundle bundle, boolean complete) {
            if (active != this) return;
            var matches = bundle == null ? null : bundle.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION);
            String text = matches == null || matches.isEmpty() ? null : matches.get(0);
            if (!resumed || !allowed.getAsBoolean()) finish("error", "aborted");
            else if (text == null || text.trim().isEmpty()) {
                if (complete) finish("error", "no-speech");
            } else if (text.length() > 32_768) finish("error", "unavailable");
            else if (complete) finish("final", text);
            else reply.postMessage(request.response("partial", text));
        }

        @Override public void onReadyForSpeech(Bundle params) {
            if (active != this) return;
            if (!resumed || !allowed.getAsBoolean()) finish("error", "aborted");
            else if (!stopping) {
                timer.removeCallbacks(timeout); // Bound startup only, not active dictation.
                reply.postMessage(request.response("ready", null));
            }
        }

        @Override public void onError(int code) {
            finish("error", switch (code) {
                case SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS -> "not-allowed";
                case SpeechRecognizer.ERROR_AUDIO -> "audio-capture";
                case SpeechRecognizer.ERROR_NO_MATCH, SpeechRecognizer.ERROR_SPEECH_TIMEOUT -> "no-speech";
                case SpeechRecognizer.ERROR_RECOGNIZER_BUSY -> "busy";
                case SpeechRecognizer.ERROR_NETWORK, SpeechRecognizer.ERROR_NETWORK_TIMEOUT -> "network";
                default -> "unavailable";
            });
        }

        @Override public void onPartialResults(Bundle data) { transcript(data, false); }
        @Override public void onResults(Bundle data) { transcript(data, true); }
        @Override public void onEndOfSpeech() {}
        @Override public void onBeginningOfSpeech() {}
        @Override public void onRmsChanged(float volume) {}
        @Override public void onBufferReceived(byte[] data) {}
        @Override public void onEvent(int event, Bundle params) {}
    }
}
