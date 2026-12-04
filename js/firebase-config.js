// Firebase 配置。留空（null）时：在 Claude 链接里用 Claude 的存储，本地打开则存在浏览器里。
// 填上你在 Firebase 控制台拿到的配置后，页面就会用 Firebase 同步数据。
window.FIREBASE_CONFIG = null;

/* 填好后大概长这样（把 null 那一行替换掉）：
window.FIREBASE_CONFIG = {
  apiKey: "AIza...",
  authDomain: "你的项目.firebaseapp.com",
  projectId: "你的项目",
  storageBucket: "你的项目.appspot.com",
  messagingSenderId: "1234567890",
  appId: "1:1234567890:web:abcdef"
};
*/
