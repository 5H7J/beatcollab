/**
 * BeatCollab - Floating live chat
 * Minimal always-visible input with temporary rising messages.
 */

const liveChatState = window.__beatCollabLiveChat || (window.__beatCollabLiveChat = {
  socket: null,
  onMessage: null,
});

function destroyChat() {
  const root = document.getElementById('live-chat-root');
  if (root) root.remove();

  if (liveChatState.socket && liveChatState.onMessage) {
    liveChatState.socket.off('chat-message', liveChatState.onMessage);
  }

  liveChatState.socket = null;
  liveChatState.onMessage = null;
}

function initChat(socket, roomCode) {
  if (!roomCode || !socket) return;

  destroyChat();

  const root = document.createElement('div');
  root.id = 'live-chat-root';
  root.className = 'live-chat-root';
  root.innerHTML = `
    <div class="live-chat-head">
      <span class="live-chat-title">Room chat</span>
      <span class="live-chat-hint">Enter to send</span>
    </div>
    <div id="live-chat-stream" class="live-chat-stream" aria-hidden="true"></div>
    <div class="live-chat-composer">
      <input
        id="live-chat-input"
        class="live-chat-input"
        type="text"
        placeholder="Write here to chat"
        maxlength="200"
        autocomplete="off"
      />
      <button id="live-chat-send" class="live-chat-send" type="button" aria-label="Send message">Send</button>
    </div>
  `;
  document.body.appendChild(root);

  const stream = document.getElementById('live-chat-stream');
  const input = document.getElementById('live-chat-input');
  const sendBtn = document.getElementById('live-chat-send');

  function sendMsg() {
    const text = input.value.trim();
    if (!text) return;
    socket.emit('chat-message', { roomCode, text });
    input.value = '';
  }

  function spawnMessage(from, text, isSelf) {
    const bubble = document.createElement('div');
    const drift = ((Math.random() * 44) - 22).toFixed(0);
    const rise = (220 + Math.random() * 90).toFixed(0);
    const duration = (4.6 + Math.random() * 1.2).toFixed(2);

    bubble.className = 'live-chat-bubble' + (isSelf ? ' live-chat-bubble-self' : '');
    bubble.style.setProperty('--chat-drift', drift + 'px');
    bubble.style.setProperty('--chat-rise', rise + 'px');
    bubble.style.setProperty('--chat-duration', duration + 's');
    bubble.innerHTML = `
      <span class="live-chat-bubble-author">${escHtml(from)}</span>
      <span class="live-chat-bubble-text">${escHtml(text)}</span>
    `;

    stream.appendChild(bubble);
    window.setTimeout(() => bubble.remove(), (parseFloat(duration) * 1000) + 500);
  }

  sendBtn.addEventListener('click', sendMsg);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') sendMsg();
  });

  liveChatState.onMessage = ({ userId, username: from, text }) => {
    spawnMessage(from, text, userId === getUserId());
  };
  liveChatState.socket = socket;
  socket.on('chat-message', liveChatState.onMessage);

  function escHtml(s) {
    return String(s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }
}
