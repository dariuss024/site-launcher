# Super Simple Setup Guide

Follow these steps to set up your own instance of this project.
You will need a free Github and Vercel account. Make sure to link your Github account to Vercel.

## 1. Fork
1. Click **Fork** on this repository.

## 2. Deploy with Vercel
1. Visit [Vercel](https://vercel.com/) and select **Add New → Project**.
2. Import your new GitHub repository.
3. Under Framework Preset, select **Other**.
4. Under **Environment Variables**, add:

| Name | Value |
|---|---|
| `CROSS_SITE_COOKIES` | `1` |
| `PASSWORD` | Your chosen password |

**Important:** Keep your password private! Anyone using your website consumes resources from your Vercel account and may use up your usage limits.

5. Click **Deploy** and copy your website's URL once finished.

## 3. Run Through OneCompiler (optional, harder to detect)
1. Open [OneCompiler HTML](https://onecompiler.com/html).
2. Paste the HTML code from this repository into the editor.
3. Find URL field and paste your Vercel deployment URL.
