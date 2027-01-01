#ifndef VOICE_CORE_H
#define VOICE_CORE_H
#include <stdint.h>
#include <stddef.h>
#include <stdbool.h>
#ifdef __cplusplus
extern "C" {
#endif

// ABI 1. All functions are synchronous. Only local recognizers can use this bridge.
enum {
    VOICE_OK = 0, VOICE_CHECKING = 1, VOICE_NOT_AVAILABLE = 2, VOICE_UNSUPPORTED_LANGUAGE = 3,
    VOICE_MISSING_MODEL = 4, VOICE_INSTALLING = 5, VOICE_INSTALL_FAILED = 6, VOICE_COOLING = 7,
    VOICE_PERMISSION_REQUIRED = 8, VOICE_DENIED = 9, VOICE_RESTRICTED = 10,
    VOICE_OFFLINE = 11, VOICE_INVALID_MODEL = 12,
    VOICE_PROVIDER_FAILED = 20, VOICE_NO_RESULT = 21, VOICE_TIMEOUT = 22, VOICE_INVALID_AUDIO = 23,
    VOICE_CONFIG = 101, VOICE_RANGE = 102, VOICE_POSITION = 103, VOICE_TOO_LARGE = 104,
    VOICE_BACKPRESSURE = 105, VOICE_CLOSED = 106, VOICE_NOT_PERMITTED = 107,
    VOICE_WRONG_PROVIDER = 108, VOICE_MISMATCHED_INPUT = 109, VOICE_STALE = 110,
    VOICE_INVALID_RESULT = 111, VOICE_UNRESOLVED = 112, VOICE_ORDER = 113, VOICE_BUDGET = 114
};
typedef struct VoiceLive VoiceLive;
enum {
    VOICE_LIVE_PREVIEW = 1, VOICE_LIVE_REFINE = 2,
    VOICE_LIVE_SEAL = 4, VOICE_LIVE_SPEAKING = 8
};
VoiceLive *voice_live_open(void);
uint32_t voice_live_push(VoiceLive *state, const int16_t *samples, size_t count, float probability);
void voice_live_close(VoiceLive *state);

typedef struct VoiceSession VoiceSession;
typedef struct {
    uint64_t sequence;
    uint64_t first_sample;
    const int16_t *samples;
    size_t count;
} VoiceWindow;

// Use one serial owner per handle. Strings are null-terminated UTF-8.
// availability is the result of the host's preflight for this exact engine and language.
int32_t voice_core_open(uint64_t run, bool embedded, const char *name, const char *revision,
                        const char *language, int32_t availability, VoiceSession **out);
void voice_core_close(VoiceSession *session);
// Push contiguous 16 kHz mono samples. Drain after each push and after seal.
int32_t voice_core_push(VoiceSession *session, uint64_t first_sample, const int16_t *samples, size_t count);
int32_t voice_core_seal(VoiceSession *session);
// count == 0 means no request. Copy the samples before the next call on this handle.
int32_t voice_core_next(VoiceSession *session, VoiceWindow *out);
// A final result must match the active request. Only pass nonempty text on success.
// VOICE_NO_RESULT marks this window missing and permits the next window.
// Close on any other failure. No implicit retry or fallback is allowed.
int32_t voice_core_resolve(VoiceSession *session, uint64_t sequence, const char *name,
                          const char *revision, int32_t status, const uint8_t *text, size_t length);
// For a nonempty contiguous queue. UINT64_MAX means no text yet, 0 means send now.
uint64_t voice_core_due(size_t units, uint64_t oldest_ms, uint64_t now_ms, bool stopped,
                        size_t threshold, uint64_t delay_ms);
#ifdef __cplusplus
}
#endif
#endif
