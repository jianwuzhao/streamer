"""Generate a local PCM WAV using a Qwen3-TTS Base model and a role reference."""

import argparse
import base64
from contextlib import redirect_stdout
import json
from queue import Queue
import sys
from threading import Event, Thread
from pathlib import Path
import wave

import numpy as np


ROLES = {"xiaxia", "lubai", "guyu", "beila"}


class TorchVoice:
    sample_rate = 24000

    def __init__(self, model_path):
        import torch
        from qwen_tts import Qwen3TTSModel

        self.torch = torch
        cuda = torch.cuda.is_available()
        self.model = Qwen3TTSModel.from_pretrained(
            str(model_path), local_files_only=True, device_map="cuda:0" if cuda else "cpu",
            dtype=torch.float16 if cuda else torch.float32, attn_implementation="sdpa",
        )
        self.prompts = {}

    def generate(self, text, reference, transcript, max_tokens):
        import soundfile

        stamp = (reference.stat().st_mtime_ns, transcript)
        if reference not in self.prompts or self.prompts[reference][0] != stamp:
            samples, rate = soundfile.read(str(reference), dtype="float32")
            prompt = self.model.create_voice_clone_prompt(
                ref_audio=(samples, rate), ref_text=transcript, x_vector_only_mode=not transcript,
            )
            self.prompts[reference] = (stamp, prompt)
        self.torch.manual_seed(42)
        audio, rate = self.model.generate_voice_clone(
            text=text, language="Chinese", voice_clone_prompt=self.prompts[reference][1],
            max_new_tokens=max_tokens,
        )
        if rate != self.sample_rate:
            raise ValueError(f"Unexpected sample rate: {rate}")
        samples = np.asarray(audio[0], dtype=np.float32).reshape(-1)
        frames_per_chunk = self.sample_rate * 32 // 100
        for start in range(0, samples.size, frames_per_chunk):
            yield samples[start:start + frames_per_chunk]


def load_model(path):
    if sys.platform == "win32":
        return TorchVoice(path)
    from mlx_audio.tts.utils import load_model as load_mlx_model
    return load_mlx_model(str(path))


def generate_audio(model, text, reference, transcript, max_tokens, stream):
    if isinstance(model, TorchVoice):
        yield from model.generate(text, reference, transcript, max_tokens)
        return
    import mlx.core as mx

    mx.random.seed(42)
    for part in model.generate(
        text, lang_code="chinese", ref_audio=str(reference), ref_text=transcript,
        max_tokens=max_tokens, stream=stream, streaming_interval=0.32,
    ):
        yield part.audio


def generate_pcm(model, text, reference, *, stream=False):
    transcript_file = reference.with_suffix(".txt")
    transcript = transcript_file.read_text(encoding="utf-8").strip() if transcript_file.is_file() else None
    for audio in generate_audio(model, text, reference, transcript or None, min(2048, 32 * len(text) + 96), stream):
        samples = np.asarray(audio, dtype=np.float32).reshape(-1)
        if samples.size:
            yield (np.clip(samples, -1, 1) * 32767).astype("<i2").tobytes()


def worker(model_path, references):
    protocol = sys.stdout
    requests = Queue()
    cancelled = {}
    stdin_closed = Event()

    def send(**message):
        print(json.dumps(message, ensure_ascii=False), file=protocol, flush=True)

    def receive():
        try:
            for line in sys.stdin:
                try:
                    message = json.loads(line)
                except ValueError:
                    continue
                if not isinstance(message, dict):
                    continue
                if isinstance(message.get("cancel"), int):
                    event = cancelled.get(message["cancel"])
                    if event:
                        event.set()
                elif isinstance(message.get("id"), int):
                    event = Event()
                    cancelled[message["id"]] = event
                    requests.put((message, event))
        finally:
            stdin_closed.set()
            requests.put(None)

    Thread(target=receive, daemon=True).start()
    with redirect_stdout(sys.stderr):
        model = load_model(model_path)
        send(type="ready", sampleRate=model.sample_rate)
        while not stdin_closed.is_set():
            item = requests.get()
            if item is None:
                return
            message, cancel = item
            job = message["id"]
            try:
                text, profile = message.get("text"), message.get("profileId")
                if not isinstance(text, str) or not 1 <= len(text.strip()) <= 500 or profile not in ROLES:
                    raise ValueError("Invalid text or profile")
                if not cancel.is_set() and not stdin_closed.is_set():
                    stream = generate_pcm(model, text.strip(), references / f"{profile}.wav", stream=True)
                    try:
                        for pcm in stream:
                            if cancel.is_set() or stdin_closed.is_set():
                                break
                            send(id=job, type="audio", pcm=base64.b64encode(pcm).decode("ascii"))
                    finally:
                        stream.close()
                send(id=job, type="end")
            except Exception as error:
                print(error, file=sys.stderr, flush=True)
                send(id=job, type="error")
            finally:
                cancelled.pop(job, None)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--model", type=Path, required=True)
    parser.add_argument("--worker", action="store_true")
    parser.add_argument("--references", type=Path)
    parser.add_argument("--reference", type=Path)
    parser.add_argument("--text-file", type=Path)
    parser.add_argument("--output", type=Path)
    args = parser.parse_args()

    if args.worker:
        if args.references is None:
            parser.error("--worker requires --references")
        worker(args.model, args.references)
        return
    if not all((args.reference, args.text_file, args.output)):
        parser.error("--reference, --text-file and --output are required")
    text = args.text_file.read_text(encoding="utf-8").strip()
    if not 1 <= len(text) <= 500:
        parser.error("text must contain 1–500 characters")
    model = load_model(args.model)
    with wave.open(str(args.output), "wb") as output:
        output.setnchannels(1)
        output.setsampwidth(2)
        output.setframerate(model.sample_rate)
        for pcm in generate_pcm(model, text, args.reference):
            output.writeframes(pcm)


if __name__ == "__main__":
    main()
