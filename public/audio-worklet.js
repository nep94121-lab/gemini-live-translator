/**
 * AudioWorkletProcessor thu âm chuẩn 16kHz PCM 16-bit Little-Endian,
 * tích hợp:
 * - Bộ lọc thông thấp 1 cực (anti-aliasing 7.2kHz) + nội suy tuyến tính liên khung khi downsample về 16000Hz
 * - Bộ đệm đón đầu (Pre-roll Ring Buffer 240ms) chống mất phụ âm đầu câu
 * - Khuếch đại mềm (Soft-knee Makeup Gain 2.2x) + chống vọng loa (echo-guard) khi loa đang phát
 * - Đóng gói 60ms (960 mẫu) + Hysteresis VAD (~580ms) + đuôi tắt dần 64ms (1024 mẫu)
 */
class PcmNoiseGateProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.noiseThreshold = 0.003; // Ngưỡng bắt đầu giọng nói (phù hợp mic thực tế 0.002-0.025)
    this.silenceMsThreshold = 580; // Thời gian nghỉ tự nhiên giữa các vế câu tiếng Việt (ms)
    this.minVoiceMs = 220; // Bỏ qua tiếng click/chạm mic ngắn < 220ms
    this.speechGain = 2.2; // Khuếch đại mềm cho giọng nói nhỏ

    this.speakerPlaying = false;
    this.echoThresholdBoost = 1.6;
    this.echoGainAttenuation = 0.72;

    this.isSpeaking = false;
    this.lastVoiceTimeMs = 0;
    this.activeVoiceMs = 0;
    this.processedSamples16k = 0;

    // Bộ đệm đón đầu 240ms ở 16kHz (3840 mẫu) để không bao giờ cắt chữ đầu câu
    this.preRollSize = 3840;
    this.preRollRing = new Int16Array(this.preRollSize);
    this.preRollWrite = 0;
    this.preRollCount = 0;

    // Bộ đệm gửi đi (960 mẫu = 60ms mỗi gói ở 16kHz)
    this.bufferSize = 960;
    this.accumBuffer = new Int16Array(this.bufferSize);
    this.accumIndex = 0;

    // Trạng thái lọc thông thấp & nội suy tuyến tính liên tục khi downsample về 16kHz
    this.resamplePos = 0;
    this.lpState = 0;
    this.prevSample = 0;
    this.lastOutputSample = 0;
    this._lpBuf = null;

    this.port.onmessage = (event) => {
      const data = event.data || {};
      if (typeof data.noiseThreshold === 'number') {
        this.noiseThreshold = Math.max(0.0008, data.noiseThreshold);
      }
      if (typeof data.silenceMsThreshold === 'number') {
        this.silenceMsThreshold = Math.max(
          350,
          Math.min(2000, data.silenceMsThreshold)
        );
      }
      if (typeof data.speechGain === 'number') {
        this.speechGain = Math.max(1.0, Math.min(4.0, data.speechGain));
      }
      if (data.type === 'setSpeakerPlaying') {
        this.speakerPlaying = Boolean(data.playing ?? data.speakerPlaying);
      } else if (typeof data.speakerPlaying === 'boolean') {
        this.speakerPlaying = data.speakerPlaying;
      }
      if (typeof data.echoThresholdBoost === 'number') {
        this.echoThresholdBoost = Math.max(
          1.0,
          Math.min(3.0, data.echoThresholdBoost)
        );
      }
      if (typeof data.echoGainAttenuation === 'number') {
        this.echoGainAttenuation = Math.max(
          0.3,
          Math.min(1.0, data.echoGainAttenuation)
        );
      }
    };
  }

  _pushSample16k(int16Sample, rms) {
    this.lastOutputSample = int16Sample;
    this.accumBuffer[this.accumIndex++] = int16Sample;
    if (this.accumIndex >= this.bufferSize) {
      this.flushBuffer(rms);
    }
  }

  _pushPreRoll(int16Sample) {
    this.preRollRing[this.preRollWrite] = int16Sample;
    this.preRollWrite = (this.preRollWrite + 1) % this.preRollSize;
    if (this.preRollCount < this.preRollSize) {
      this.preRollCount += 1;
    }
  }

  _flushPreRollToAccum(rms) {
    if (this.preRollCount === 0) return;
    const startIdx =
      (this.preRollWrite - this.preRollCount + this.preRollSize) %
      this.preRollSize;
    for (let k = 0; k < this.preRollCount; k++) {
      const sample = this.preRollRing[(startIdx + k) % this.preRollSize];
      this._pushSample16k(sample, rms);
    }
    this.preRollCount = 0;
  }

  _appendCleanSilenceTail(samplesCount = 1024) {
    // Đẩy 64ms đuôi tắt dần mượt từ mẫu cuối rồi 0 để dứt câu tự nhiên không tạo tiếng click
    const fadeLen = Math.min(64, samplesCount);
    const startSample = this.lastOutputSample || 0;
    for (let i = 0; i < fadeLen; i++) {
      const decayed = Math.round(startSample * (1 - (i + 1) / fadeLen));
      this._pushSample16k(decayed, 0);
    }
    for (let i = fadeLen; i < samplesCount; i++) {
      this._pushSample16k(0, 0);
    }
    this.lastOutputSample = 0;
    this.flushBuffer(0);
  }

  process(inputs) {
    const input = inputs[0];
    if (!input || !input[0] || input[0].length === 0) return true;

    const channelData = input[0];
    const inLen = channelData.length;
    const actualRate =
      typeof sampleRate === 'number' && sampleRate > 0 ? sampleRate : 16000;

    // 1. Tính năng lượng RMS trên khung gốc
    let sumSquares = 0;
    for (let i = 0; i < inLen; i++) {
      const s = channelData[i];
      sumSquares += s * s;
    }
    const rms = Math.sqrt(sumSquares / inLen);

    const effectiveGain = this.speakerPlaying
      ? Math.max(1.0, this.speechGain * this.echoGainAttenuation)
      : this.speechGain;

    // 2. Chuyển đổi sang mẫu 16kHz (lọc thông thấp 7.2kHz + nội suy tuyến tính) + khuếch đại mềm
    const ratio = actualRate / 16000;
    const outSamples = [];
    if (Math.abs(ratio - 1) < 0.01) {
      for (let i = 0; i < inLen; i++) {
        const boosted = Math.tanh(channelData[i] * effectiveGain);
        outSamples.push(boosted < 0 ? boosted * 0x8000 : boosted * 0x7fff);
      }
      this.prevSample = channelData[inLen - 1];
    } else {
      if (!this._lpBuf || this._lpBuf.length < inLen) {
        this._lpBuf = new Float32Array(inLen);
      }
      const filtered = this._lpBuf;
      const dt = 1 / actualRate;
      const rc = 1 / (2 * Math.PI * 7200);
      const alpha = dt / (rc + dt);
      let lp = this.lpState;
      for (let i = 0; i < inLen; i++) {
        lp = lp + alpha * (channelData[i] - lp);
        filtered[i] = lp;
      }
      this.lpState = lp;

      while (this.resamplePos < inLen - 1) {
        const idx0 = Math.floor(this.resamplePos);
        const frac = this.resamplePos - idx0;
        const s0 = idx0 < 0 ? this.prevSample : filtered[idx0];
        const s1 = filtered[idx0 + 1];
        const interp = s0 + frac * (s1 - s0);
        const boosted = Math.tanh(interp * effectiveGain);
        outSamples.push(boosted < 0 ? boosted * 0x8000 : boosted * 0x7fff);
        this.resamplePos += ratio;
      }
      this.prevSample = filtered[inLen - 1];
      this.resamplePos -= inLen;
    }

    const frameDurationMs = (outSamples.length / 16000) * 1000;
    this.processedSamples16k += outSamples.length;
    const nowMs = (this.processedSamples16k / 16000) * 1000;

    // 3. Hysteresis VAD + echo-guard boost khi loa đang phát
    const gateMultiplier = this.speakerPlaying ? this.echoThresholdBoost : 1.0;
    const startGate = this.noiseThreshold * gateMultiplier;
    const holdGate = Math.max(0.0009, startGate * 0.35);
    const aboveGate = rms >= (this.isSpeaking ? holdGate : startGate);

    if (aboveGate) {
      if (!this.isSpeaking) {
        this.isSpeaking = true;
        this.activeVoiceMs = 0;
        this.port.postMessage({ type: 'speech_start', rms });
        this._flushPreRollToAccum(rms);
      }
      this.activeVoiceMs += frameDurationMs;
      this.lastVoiceTimeMs = nowMs;
    } else if (
      this.isSpeaking &&
      nowMs - this.lastVoiceTimeMs >= this.silenceMsThreshold
    ) {
      this.isSpeaking = false;
      const voicedMs = Math.round(this.activeVoiceMs);
      this.activeVoiceMs = 0;
      if (voicedMs >= this.minVoiceMs) {
        this._appendCleanSilenceTail(1024);
        this.port.postMessage({
          type: 'speech_end',
          silenceMs: Math.round(nowMs - this.lastVoiceTimeMs),
          activeVoiceMs: voicedMs,
        });
      } else {
        this.accumIndex = 0;
        this.port.postMessage({
          type: 'speech_cancel',
          activeVoiceMs: voicedMs,
        });
      }
    }

    // 4. Khi chưa nói: lưu vào bộ đệm đón đầu 240ms
    if (!this.isSpeaking) {
      for (let i = 0; i < outSamples.length; i++) {
        this._pushPreRoll(outSamples[i]);
      }
      return true;
    }

    // 5. Khi đang trong câu nói: giữ nguyên 100% biên độ âm thanh
    for (let i = 0; i < outSamples.length; i++) {
      this._pushSample16k(outSamples[i], rms);
    }

    return true;
  }

  flushBuffer(rms = 0) {
    if (this.accumIndex === 0) return;
    const chunk = this.accumBuffer.slice(0, this.accumIndex);
    this.accumIndex = 0;
    this.port.postMessage(
      {
        type: 'pcm_chunk',
        pcm16: chunk.buffer,
        rms,
      },
      [chunk.buffer]
    );
  }
}

registerProcessor('pcm-noise-gate-processor', PcmNoiseGateProcessor);
