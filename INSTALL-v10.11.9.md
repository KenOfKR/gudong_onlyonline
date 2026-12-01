# v10.11.9 安裝說明

1. 解壓完整專案。
2. 在專案根目錄執行 `npm install`。
3. 執行 `npm test`。
4. 使用原本設定好的本機 HTTP Server 或 GitHub Pages 開啟。
5. 強制重新整理（Ctrl+Shift+R），確認標題顯示 v10.11.9。

不需要重新部署 Firestore Rules 或 Cloudflare Room Auth Worker。

注意：投票進度由可信房主從既有無票向提交標記計算，向其他參與者同步的內容只有數量。該數量是畫面提示，不作為封票依據；真正的封票仍依原有私密標記與可信封票證明。
