# Firestore Rules v10.11.17 部署說明

v10.11.71 的正式開局保護依賴這份 Rules。只更新 Pages 或 Cloudflare Worker，**不會自動改變 Firebase 目前正在執行的 Security Rules**。

## 正式部署

在有 Firebase 專案部署權限的環境，於專案根目錄執行：

```bash
firebase deploy --only firestore:rules --project gudong-787878 --non-interactive
```

此專案的 `firebase.json` 已指向 `FIRESTORE-RULES-v10.11.17-COMPLETE.rules`。

## GitHub Actions 自動部署

新增工作流程 `.github/workflows/firestore-rules-deploy.yml`。要讓主線更新後自動部署，需在 GitHub Repository Settings → Secrets and variables → Actions 新增：

- 名稱：`FIREBASE_SERVICE_ACCOUNT`
- 值：具備此 Firebase 專案 Rules 部署權限的 Service Account JSON。

若 Secret 不存在，工作流程會明確標示「跳過」，不會假裝已部署。部署狀態以 GitHub Actions 的 **Deploy Firestore Rules** 步驟為準。

## 需要通過的規則驗收

- 7 位真人、空位 1：客戶端不得把等待房間改成開局狀態。
- 8 位真人但沒有 Worker 核發的有效許可：仍然不能開局。
- 8 位真人且許可有效：只有可信房主可以開始。
- Room 或 Root 已有 `forcedClosed: true`：舊分頁不能重新建立或復活房間。
- 客戶端不得直接改寫 `lastActivityAt` 或強制關閉欄位。
