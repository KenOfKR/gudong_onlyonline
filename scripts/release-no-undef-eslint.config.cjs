'use strict';

const readonly = [
  'GD', 'firebase', 'window', 'document', 'navigator', 'localStorage', 'sessionStorage',
  'location', 'history', 'screen', 'fetch', 'URL', 'URLSearchParams', 'Image', 'Audio',
  'Blob', 'File', 'FileReader', 'XMLHttpRequest', 'MutationObserver', 'ResizeObserver',
  'IntersectionObserver', 'requestAnimationFrame', 'cancelAnimationFrame', 'performance',
  'CustomEvent', 'Event', 'HTMLElement', 'Element', 'Node', 'NodeList', 'HTMLInputElement',
  'HTMLTextAreaElement', 'HTMLButtonElement', 'HTMLSelectElement', 'getComputedStyle',
  'matchMedia', 'devicePixelRatio', 'alert', 'confirm', 'prompt', 'btoa', 'atob', 'unescape',
  'encodeURIComponent', 'decodeURIComponent', 'crypto', 'BroadcastChannel', 'speechSynthesis',
  'SpeechSynthesisUtterance', 'SpeechRecognition', 'webkitSpeechRecognition', 'AudioContext',
  'webkitAudioContext', 'MediaRecorder', 'FormData', 'Headers', 'Request', 'Response',
  'AbortController', 'AbortSignal', 'WebSocket', 'DOMParser', 'CSS', 'open', 'close',
  'setImmediate', 'global', 'globalThis', 'process', 'require', 'module', '__dirname',
  '__filename', 'Buffer', 'console', 'setTimeout', 'clearTimeout', 'setInterval',
  'clearInterval', 'self', 'requestIdleCallback', 'TextEncoder', 'TextDecoder'
];

module.exports = [{
  languageOptions: {
    ecmaVersion: 'latest',
    sourceType: 'script',
    globals: Object.fromEntries(readonly.map(name => [name, 'readonly']))
  },
  rules: {
    'no-undef': 'error'
  }
}];
