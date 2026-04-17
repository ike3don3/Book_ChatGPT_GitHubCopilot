import os
from pathlib import Path
from tempfile import NamedTemporaryFile

import pandas as pd
import streamlit as st
from openai import OpenAI


st.set_page_config(page_title="DataFrame読み上げアプリ", page_icon="🔊", layout="wide")
st.title("🔊 DataFrame内容の日本語読み上げアプリ")
st.caption("CSVをアップロードすると、AIが内容を自然な日本語で説明し、音声で読み上げます。")

api_key = os.getenv("OPENAI_API_KEY")
if not api_key:
    st.error("環境変数 OPENAI_API_KEY を設定してください。")
    st.stop()

client = OpenAI(api_key=api_key)


@st.cache_data
def load_dataframe(uploaded_file) -> pd.DataFrame:
    if uploaded_file.name.lower().endswith(".csv"):
        return pd.read_csv(uploaded_file)
    if uploaded_file.name.lower().endswith((".xlsx", ".xls")):
        return pd.read_excel(uploaded_file)
    raise ValueError("CSV か Excel ファイルをアップロードしてください。")


def create_japanese_narration(df: pd.DataFrame, max_rows: int) -> str:
    trimmed_df = df.head(max_rows)
    table_text = trimmed_df.to_markdown(index=False)

    system_prompt = (
        "あなたはデータアナリスト兼ナレーターです。"
        "与えられた表の内容を、聞き取りやすく自然な日本語で説明してください。"
        "ただし、事実のみ述べ、推測はしません。"
    )
    user_prompt = f"""
次のDataFrameの内容を、日本語で1分程度の読み上げ原稿にしてください。
- 最初にデータの概要（行数・列名）
- 重要な傾向を3点
- 最後に短いまとめ

行数: {len(df)}
列名: {', '.join(df.columns.astype(str).tolist())}

先頭{max_rows}行のデータ:
{table_text}
"""

    completion = client.chat.completions.create(
        model="gpt-4.1-mini",
        temperature=0.3,
        messages=[
            {"role": "system", "content": system_prompt},
            {"role": "user", "content": user_prompt},
        ],
    )
    return completion.choices[0].message.content.strip()


def generate_speech(text: str, voice: str) -> bytes:
    with NamedTemporaryFile(suffix=".mp3", delete=False) as tmp_file:
        tmp_path = Path(tmp_file.name)

    try:
        speech = client.audio.speech.create(
            model="gpt-4o-mini-tts",
            voice=voice,
            input=text,
            instructions="ニュースキャスターのように、明瞭で自然な日本語で読み上げてください。",
        )
        speech.stream_to_file(tmp_path)
        return tmp_path.read_bytes()
    finally:
        if tmp_path.exists():
            tmp_path.unlink()


uploaded = st.file_uploader("CSV / Excelファイルをアップロード", type=["csv", "xlsx", "xls"])

if uploaded is not None:
    try:
        df = load_dataframe(uploaded)
    except Exception as exc:
        st.exception(exc)
        st.stop()

    st.subheader("データプレビュー")
    st.dataframe(df, use_container_width=True)

    col1, col2 = st.columns(2)
    with col1:
        max_rows = st.slider("読み上げ原稿作成に使う先頭行数", min_value=3, max_value=min(30, len(df)), value=min(10, len(df)))
    with col2:
        voice = st.selectbox("音声", ["alloy", "ash", "coral", "sage", "verse"], index=3)

    if st.button("原稿を作成して読み上げる", type="primary"):
        with st.spinner("原稿を生成中..."):
            script_text = create_japanese_narration(df, max_rows=max_rows)
        st.subheader("読み上げ原稿")
        st.write(script_text)

        with st.spinner("音声を生成中..."):
            audio_bytes = generate_speech(script_text, voice=voice)

        st.subheader("読み上げ音声")
        st.audio(audio_bytes, format="audio/mp3")
        st.download_button(
            label="MP3をダウンロード",
            data=audio_bytes,
            file_name="df_reading.mp3",
            mime="audio/mpeg",
        )
else:
    st.info("まずはCSVまたはExcelファイルをアップロードしてください。")
