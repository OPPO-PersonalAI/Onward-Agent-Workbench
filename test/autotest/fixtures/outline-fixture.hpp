// SPDX-FileCopyrightText: 2026 OPPO
// SPDX-License-Identifier: Apache-2.0

#ifndef ONWARD_OUTLINE_FIXTURE_HPP
#define ONWARD_OUTLINE_FIXTURE_HPP

#define OUTLINE_MAX_FRAMES 1024
#define OUTLINE_CLAMP(val, lo, hi) ((val) < (lo) ? (lo) : ((val) > (hi) ? (hi) : (val)))

typedef unsigned long OutlineFrameIndex;
using OutlineSampleBuffer = int*;

constexpr int kOutlineDefaultSampleRate = 48000;
struct stat g_outline_stat_var;

/* Comment trap — none of these should appear in the Outline:
class FakeCommentOnlyClass {};
int fakeCommentOnlyFunc() { return 0; }
*/
const char* kRawTrap = R"(class FakeRawLiteralClass {}; void fakeRawFunc() {})";

namespace audio::dsp {

enum class PipelineState : unsigned char {
  Idle = 0,
  Running = 1,
  Fault = 2
};

template <typename SampleT>
class OUTLINE_EXPORT AudioPipeline final {
public:
  AudioPipeline(int channels);
  ~AudioPipeline();

  int processFrame(
      const SampleT* input,
      int frameCount
  ) const noexcept;

  bool operator==(const AudioPipeline& other) const;

  int channelCount_;
  PipelineState currentState_;
};

} // namespace audio::dsp

inline int freeSignalScore(int value) {
  int bonus = 0;
  if (value > 10) {
    bonus = 2;
  }
else if (value < 0) {
    bonus = -1;
  }
  return value + bonus;
}

template <typename SampleT>
int audio::dsp::AudioPipeline<SampleT>::processFrame(
    const SampleT* input,
    int frameCount
) const noexcept {
  int total = frameCount;
  if (input == nullptr) {
    return 0;
  }
  return total + channelCount_;
}

#endif // ONWARD_OUTLINE_FIXTURE_HPP
