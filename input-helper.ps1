# co-watch input helper (Windows). Started by server.js only when the owner is about to hand over remote control.
# Reads one command per line (UTF-8) on stdin and injects mouse/keyboard input on this PC:
#   N i       control starts, on display i (0 is the main one). Everything below is ignored until this arrives.
#   M x y     move the cursor; x,y are 0..1 across that display
#   D b | U b mouse button down / up      (b: 0 left, 1 middle, 2 right)
#   W dx dy   wheel (browser units, already scaled by the server)
#   K vk 1|0  virtual key down(1) / up(0) [+e for extended keys: "K 37 1 e"]
#   T ch      type one character
#   S vk ch   press one key as part of a shortcut (Ctrl or Alt is being held); vk is used if ch isn't on this keyboard
#   R         control ended: let go of everything that is still held
#   Q         let go of everything and quit (also happens when stdin closes)
# Prints "READY x,y,w,h;..." (one entry per display, main one first) when started, and "PANIC" if Ctrl+Alt+Shift+X is
# pressed on the real keyboard (emergency stop).
# With -DryRun it prints what it would do instead of touching the mouse and keyboard. The tests use that.
param([switch]$DryRun)

$src = @'
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class Helper {
  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int L, T, R, B; }
  [StructLayout(LayoutKind.Sequential)] struct MOUSEINPUT { public int dx, dy; public uint data, flags, time; public IntPtr extra; }
  [StructLayout(LayoutKind.Sequential)] struct KEYBDINPUT { public ushort vk, scan; public uint flags, time; public IntPtr extra; }
  [StructLayout(LayoutKind.Explicit)] struct UNION { [FieldOffset(0)] public MOUSEINPUT mi; [FieldOffset(0)] public KEYBDINPUT ki; }
  [StructLayout(LayoutKind.Sequential)] struct INPUT { public uint type; public UNION u; }
  [StructLayout(LayoutKind.Sequential)] struct MSG { public IntPtr hwnd; public uint message; public IntPtr w, l; public uint time; public int x, y; }
  delegate bool MonitorProc(IntPtr mon, IntPtr dc, ref RECT r, IntPtr data);
  delegate IntPtr HookProc(int code, IntPtr w, IntPtr l);

  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr ctx);
  [DllImport("user32.dll")] static extern bool EnumDisplayMonitors(IntPtr dc, IntPtr clip, MonitorProc cb, IntPtr data);
  [DllImport("user32.dll")] static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] static extern void mouse_event(uint f, int dx, int dy, int data, UIntPtr extra);
  [DllImport("user32.dll")] static extern void keybd_event(byte vk, byte scan, uint flags, UIntPtr extra);
  [DllImport("user32.dll")] static extern uint SendInput(uint n, INPUT[] inputs, int size);
  [DllImport("user32.dll")] static extern short GetAsyncKeyState(int vk);
  [DllImport("user32.dll")] static extern short GetKeyState(int vk);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern short VkKeyScanEx(char ch, IntPtr layout);
  [DllImport("user32.dll")] static extern uint MapVirtualKey(uint code, uint type);
  [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr wnd, IntPtr pid);
  [DllImport("user32.dll")] static extern IntPtr GetKeyboardLayout(uint thread);
  [DllImport("user32.dll", SetLastError = true)] static extern IntPtr SetWindowsHookEx(int id, HookProc cb, IntPtr module, uint thread);
  [DllImport("user32.dll")] static extern IntPtr CallNextHookEx(IntPtr hook, int code, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] static extern int GetMessage(out MSG m, IntPtr wnd, uint min, uint max);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern IntPtr GetModuleHandle(string name);

  const uint WHEEL = 0x0800, HWHEEL = 0x1000, KEYUP = 0x0002, EXT = 0x0001, UNICODE = 0x0004;
  static readonly uint[] DOWN = { 0x0002, 0x0020, 0x0008 }, UP = { 0x0004, 0x0040, 0x0010 };   // left, middle, right
  static readonly object gate = new object();
  static readonly List<int> keys = new List<int>();        // held right now: virtual key, + 256 for an extended key
  static readonly List<int> buttons = new List<int>();
  static readonly List<RECT> screens = new List<RECT>();
  static RECT screen;
  static bool active, dry;

  // ---- the only places that touch the real mouse and keyboard ----
  static void Say(string s) { Console.WriteLine(s); Console.Out.Flush(); }
  static void Emit(int key, bool down) {
    if (dry) { Say("key " + key + (down ? " down" : " up")); return; }
    byte vk = (byte)(key & 255);
    keybd_event(vk, (byte)MapVirtualKey(vk, 0), (down ? 0u : KEYUP) | (key > 255 ? EXT : 0u), UIntPtr.Zero);
  }
  static void EmitChar(char c) {
    if (dry) { Say("char " + ((int)c).ToString("x4")); return; }
    var i = new INPUT[2];
    for (int n = 0; n < 2; n++) { i[n].type = 1; i[n].u.ki.scan = c; i[n].u.ki.flags = UNICODE | (n == 1 ? KEYUP : 0u); }
    SendInput(2, i, Marshal.SizeOf(typeof(INPUT)));
  }
  static void EmitMouse(uint flags, int data) { if (dry) Say("mouse " + flags + " " + data); else mouse_event(flags, 0, 0, data, UIntPtr.Zero); }
  static void EmitMove(int x, int y) { if (dry) Say("move " + x + " " + y); else SetCursorPos(x, y); }

  // ---- keys and buttons ----
  static void Key(int key, bool down) {
    if (down) { if (!keys.Contains(key)) keys.Add(key); } else if (!keys.Remove(key)) return;
    Emit(key, down);
  }
  static void Tap(int vk) { Emit(vk, true); Emit(vk, false); }
  static List<int> Held(params int[] vks) { return keys.FindAll(k => Array.IndexOf(vks, k & 255) >= 0); }
  static List<int> HeldShift() { return Held(0x10, 0xA0, 0xA1); }
  static List<int> HeldMods() { return Held(0x10, 0xA0, 0xA1, 0x11, 0xA2, 0xA3, 0x12, 0xA4, 0xA5); }
  static bool CapsOn() { return !dry && (GetKeyState(0x14) & 1) != 0; }
  static short Scan(char c) { return VkKeyScanEx(c, GetKeyboardLayout(GetWindowThreadProcessId(GetForegroundWindow(), IntPtr.Zero))); }

  static void Type(char c) {
    // Common characters are real key presses, so that shortcuts such as Space or K in a video player work.
    // Everything else, and what this keyboard layout doesn't have, is sent as the character itself.
    bool plain = c == ' ' || (c > 32 && c < 127 && "'\"`^~".IndexOf(c) < 0);
    short r = plain ? Scan(c) : (short)-1;
    if (r != -1 && ((r >> 8) & 6) == 0 && HeldMods().Count == HeldShift().Count) {
      bool shift = ((r >> 8) & 1) != 0;
      if (char.IsLetter(c) && CapsOn()) shift = !shift;
      var held = HeldShift();
      if (shift && held.Count == 0) { Emit(0xA0, true); Tap(r & 255); Emit(0xA0, false); }
      else if (!shift && held.Count > 0) { held.ForEach(k => Emit(k, false)); Tap(r & 255); held.ForEach(k => Emit(k, true)); }
      else Tap(r & 255);
      return;
    }
    var mods = HeldMods();
    mods.ForEach(k => Emit(k, false)); EmitChar(c); mods.ForEach(k => Emit(k, true));
  }
  static void Shortcut(int vk, char c) {
    short r = Scan(c);
    if (r != -1 && ((r >> 8) & 6) == 0) vk = r & 255;
    if (vk > 0) Tap(vk);
  }
  static void ReleaseAll() {
    active = false;
    for (int i = keys.Count - 1; i >= 0; i--) Emit(keys[i], false);
    foreach (int b in buttons) EmitMouse(UP[b], 0);
    keys.Clear(); buttons.Clear();
  }

  // ---- emergency stop: Ctrl+Alt+Shift+X ----
  // A hook sees the real keyboard separately from injected input, so whoever has control can't hide the keys by releasing them.
  static HookProc hook;                                     // kept here so it isn't garbage collected
  static readonly bool[] real = new bool[256];
  public static bool Chord(int vk, bool down, bool injected) {
    if (injected || vk < 0 || vk > 255) return false;
    real[vk] = down;
    return down && real[0x58] && (real[0xA2] || real[0xA3] || real[0x11]) && (real[0xA4] || real[0xA5] || real[0x12]) && (real[0xA0] || real[0xA1] || real[0x10]);
  }
  static void Panic() { lock (gate) ReleaseAll(); Say("PANIC"); }
  static IntPtr OnKey(int code, IntPtr w, IntPtr l) {
    if (code >= 0) {
      int msg = (int)w;
      // off this thread: Windows drops a hook that takes too long
      if (Chord(Marshal.ReadInt32(l, 0), msg == 0x100 || msg == 0x104, (Marshal.ReadInt32(l, 8) & 0x10) != 0)) ThreadPool.QueueUserWorkItem(_ => Panic());
    }
    return CallNextHookEx(IntPtr.Zero, code, w, l);
  }
  static void Watch() {
    var t = new Thread(() => {
      hook = OnKey;
      if (SetWindowsHookEx(13, hook, GetModuleHandle(null), 0) == IntPtr.Zero) Say("NOHOOK");
      MSG m; while (GetMessage(out m, IntPtr.Zero, 0, 0) > 0) { }
    });
    t.IsBackground = true; t.Start();
    var p = new Thread(() => {                              // second way to notice, for keyboards that software emulates
      bool was = false;
      while (true) {
        Thread.Sleep(40);
        bool now = (GetAsyncKeyState(0x11) & 0x8000) != 0 && (GetAsyncKeyState(0x12) & 0x8000) != 0 &&
                   (GetAsyncKeyState(0x10) & 0x8000) != 0 && (GetAsyncKeyState(0x58) & 0x8000) != 0;
        if (now && !was) Panic();
        was = now;
      }
    });
    p.IsBackground = true; p.Start();
  }

  static bool Do(string line) {
    var p = line.Split(' ');
    if (p[0] == "Q") return false;
    if (p[0] == "N") { screen = screens[int.Parse(p[1])]; active = true; return true; }
    if (p[0] == "R") { ReleaseAll(); return true; }
    if (!active) return true;
    switch (p[0]) {
      case "M": {
        double x = double.Parse(p[1], CultureInfo.InvariantCulture), y = double.Parse(p[2], CultureInfo.InvariantCulture);
        x = Math.Max(0, Math.Min(1, x)); y = Math.Max(0, Math.Min(1, y));
        EmitMove(screen.L + (int)Math.Round(x * (screen.R - screen.L - 1)), screen.T + (int)Math.Round(y * (screen.B - screen.T - 1)));
        break;
      }
      case "D": { int b = int.Parse(p[1]); if (!buttons.Contains(b)) { EmitMouse(DOWN[b], 0); buttons.Add(b); } break; }
      case "U": { int b = int.Parse(p[1]); if (buttons.Remove(b)) EmitMouse(UP[b], 0); break; }
      case "W": {
        int dx = int.Parse(p[1], CultureInfo.InvariantCulture), dy = int.Parse(p[2], CultureInfo.InvariantCulture);
        if (dy != 0) EmitMouse(WHEEL, Math.Max(-1200, Math.Min(1200, dy)));
        if (dx != 0) EmitMouse(HWHEEL, Math.Max(-1200, Math.Min(1200, dx)));
        break;
      }
      case "K": Key(int.Parse(p[1]) + (p.Length > 3 && p[3] == "e" ? 256 : 0), p[2] == "1"); break;
      case "T": foreach (char c in line.Substring(2)) Type(c); break;
      case "S": { var c = line.Substring(3 + p[1].Length); if (c.Length > 0) Shortcut(int.Parse(p[1]), c[0]); break; }
    }
    return true;
  }

  public static void Run(bool dryRun) {
    dry = dryRun;
    // real pixels on scaled displays, also when each display has its own scale (Windows 10 1607 and later)
    try { if (SetThreadDpiAwarenessContext(new IntPtr(-4)) == IntPtr.Zero) SetProcessDPIAware(); } catch (EntryPointNotFoundException) { SetProcessDPIAware(); }
    EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, (IntPtr m, IntPtr dc, ref RECT r, IntPtr d) => { if (r.L == 0 && r.T == 0) screens.Insert(0, r); else screens.Add(r); return true; }, IntPtr.Zero);
    Watch();
    Say("READY " + string.Join(";", screens.ConvertAll(r => r.L + "," + r.T + "," + (r.R - r.L) + "," + (r.B - r.T)).ToArray()));

    var input = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false));
    string line;
    while ((line = input.ReadLine()) != null) {
      lock (gate) { try { if (!Do(line)) break; } catch { /* ignore a bad line */ } }
    }
    lock (gate) ReleaseAll();
  }
}
'@

# Compile once into a cached DLL (next to this script), then just load it: first start ~10 s, later starts ~1 s.
$dll = Join-Path $PSScriptRoot 'input-helper-2.dll'      # a new number whenever Run() changes
try {
  if (-not (Test-Path $dll) -or (Get-Item $dll).LastWriteTime -lt (Get-Item $PSCommandPath).LastWriteTime) {
    Add-Type -TypeDefinition $src -OutputAssembly $dll -ErrorAction Stop
  }
  Add-Type -Path $dll -ErrorAction Stop
} catch {
  Add-Type -TypeDefinition $src -ErrorAction Stop           # the cached copy is in use or can't be written
}
[Helper]::Run($DryRun.IsPresent)
