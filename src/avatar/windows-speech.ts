import { join } from 'node:path'

export const WINDOWS_POWERSHELL = join(process.env.SystemRoot || 'C:\\Windows', // dsh-skip-sensitive
  'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')

// Use Windows Runtime voices, including the voices installed from Windows Settings.
// Plain text and file paths are passed as data, without PowerShell interpolation.
const script = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$speechType = [Windows.Media.SpeechSynthesis.SpeechSynthesizer, Windows.Media.SpeechSynthesis, ContentType=WindowsRuntime]
$streamType = [Windows.Media.SpeechSynthesis.SpeechSynthesisStream, Windows.Media.SpeechSynthesis, ContentType=WindowsRuntime]
$voices = @($speechType::AllVoices | Where-Object { $_.Language -eq $env:DAFEIYU_TTS_LOCALE })
if (!$voices.Count) { exit 3 }
$voice = $voices | Where-Object { $_.Gender.ToString() -eq $env:DAFEIYU_TTS_GENDER } | Select-Object -First 1
if (!$voice) { $voice = $voices[0] }
$synth = New-Object Windows.Media.SpeechSynthesis.SpeechSynthesizer
$synth.Voice = $voice
$synth.Options.SpeakingRate = [double]::Parse($env:DAFEIYU_TTS_RATE, [Globalization.CultureInfo]::InvariantCulture)
$text = [IO.File]::ReadAllText($env:DAFEIYU_TTS_INPUT, [Text.Encoding]::UTF8)
$asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Length -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation\`1'
} | Select-Object -First 1
$task = $asTask.MakeGenericMethod($streamType).Invoke($null, @($synth.SynthesizeTextToStreamAsync($text)))
$stream = $task.GetAwaiter().GetResult()
$audio = [System.IO.WindowsRuntimeStreamExtensions]::AsStreamForRead($stream)
try {
  $output = [IO.File]::Create($env:DAFEIYU_TTS_OUTPUT)
  try { $audio.CopyTo($output) } finally { $output.Dispose() }
} finally {
  $audio.Dispose()
}
[Console]::WriteLine($voice.DisplayName)
`

const command = Buffer.from(script, 'utf16le').toString('base64')

export function windowsSpeechCommand(input: string, output: string, locale: string, rateWpm: number, preferMale: boolean) {
  return {
    args: ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', command],
    env: {
      ...Object.fromEntries(Object.entries(process.env).map(([key, value]) => [key.toUpperCase(), value])),
      DAFEIYU_TTS_INPUT: input,
      DAFEIYU_TTS_OUTPUT: output,
      DAFEIYU_TTS_LOCALE: locale,
      DAFEIYU_TTS_RATE: (rateWpm / 190).toFixed(2),
      DAFEIYU_TTS_GENDER: preferMale ? 'Male' : 'Female',
    },
  }
}
