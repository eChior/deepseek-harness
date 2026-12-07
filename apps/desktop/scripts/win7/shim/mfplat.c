/*
 * The one export Windows 7's mfplat.dll does not have.
 *
 * Chromium's GPU path asks for an IMFDXGIDeviceManager before it knows whether media foundation
 * works. On Windows 7 the delay-loaded MFCreateDXGIDeviceManager cannot be resolved at all, the
 * loader hands back a null pointer, and the caller writes through it without checking — the
 * `mov qword ptr [rax+8], 0` at 0x4ad3df in the Electron binary.
 *
 * This shim answers the call with a shell object: the pointer is valid, every method reports
 * E_NOTIMPL, and the rest of the DLL's 156 exports are forwarded to the real mfplat.dll (shipped
 * beside this file as MFPlat_orig.dll). The caller then degrades instead of faulting.
 *
 * The vtable is longer than IMFDXGIDeviceManager's own, because the object reaches Chromium
 * through a QueryInterface that always succeeds: whatever interface it then assumes, every slot
 * it can index is a valid stub rather than past the end of an array.
 */

#include <windows.h>

typedef HRESULT (STDMETHODCALLTYPE* UnknownQueryInterface)(void* self, const GUID* iid, void** out);
typedef ULONG (STDMETHODCALLTYPE* UnknownAddRef)(void* self);
typedef ULONG (STDMETHODCALLTYPE* UnknownRelease)(void* self);
typedef HRESULT (STDMETHODCALLTYPE* DeviceManagerMethod)(void* self);

#define SHELL_SLOTS 32

typedef struct Shell {
  const void* vtable[SHELL_SLOTS];
  BYTE tail[0x60];
} Shell;

static HRESULT STDMETHODCALLTYPE ShellQueryInterface(void* self, const GUID* iid, void** out) {
  (void)iid;
  if (out == NULL) return E_POINTER;
  *out = self;
  return S_OK;
}

static ULONG STDMETHODCALLTYPE ShellAddRef(void* self) {
  (void)self;
  return 1;
}

static ULONG STDMETHODCALLTYPE ShellRelease(void* self) {
  (void)self;
  return 1;
}

static HRESULT STDMETHODCALLTYPE ShellUnsupported(void* self) {
  (void)self;
  return E_NOTIMPL;
}

__declspec(dllexport) HRESULT __stdcall MFCreateDXGIDeviceManager(UINT* resetToken, void** manager) {
  Shell* shell;
  int slot;
  if (manager == NULL) return E_POINTER;
  shell = (Shell*)HeapAlloc(GetProcessHeap(), HEAP_ZERO_MEMORY, sizeof(Shell));
  if (shell == NULL) return E_OUTOFMEMORY;
  shell->vtable[0] = (const void*)ShellQueryInterface;
  shell->vtable[1] = (const void*)ShellAddRef;
  shell->vtable[2] = (const void*)ShellRelease;
  for (slot = 3; slot < SHELL_SLOTS; slot++) shell->vtable[slot] = (const void*)ShellUnsupported;
  if (resetToken != NULL) *resetToken = 1;
  *manager = shell;
  return S_OK;
}

BOOL APIENTRY DllMain(HMODULE module, DWORD reason, LPVOID reserved) {
  (void)module;
  (void)reason;
  (void)reserved;
  return TRUE;
}
