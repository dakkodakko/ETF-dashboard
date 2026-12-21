# 국내주식 액티브 ETF 비중변화 대시보드

FunETF 구성종목 데이터를 모아, 기간별 비중 변화를 **가격효과**와 **수량효과**로 나누어 보여주는 대시보드입니다.

두 가지 방식으로 볼 수 있습니다.

| 방식 | 설명 |
|---|---|
| **웹 페이지 (GitHub Pages)** | 설치 없이 브라우저로 여는 정적 페이지. GitHub Actions 가 데이터를 자동으로 모아 배포합니다. |
| **Streamlit 앱** | 내 컴퓨터에서 `streamlit_app.py` 를 직접 실행하는 기존 방식. |

## 웹 페이지 켜는 방법 (처음 한 번)

1. 이 변경 사항을 `main` 브랜치에 합칩니다.
2. 저장소 **Settings → Pages → Build and deployment → Source** 를 **GitHub Actions** 로 바꿉니다.
3. **Actions** 탭에서 「대시보드 데이터 수집 + GitHub Pages 배포」 워크플로를 **Run workflow** 로 한 번 실행합니다.
4. 실행이 끝나면 `https://<사용자이름>.github.io/ETF-dashboard/` 에서 열립니다.

이후에는 평일 09:23, 19:23(한국시간)에 자동으로 데이터를 갱신합니다.

### 알아둘 점

- **첫 수집은 오래 걸립니다.** ETF 수 × 날짜 수만큼 요청하므로 한 번에 다 받지 못할 수 있습니다.
  받은 만큼은 캐시에 남고, 다음 실행 때 이어서 받습니다. 페이지 아래쪽에 남은 요청 수가 표시됩니다.
- 최근 7일치는 실행할 때마다 다시 받아, 뒤늦게 고쳐진 값을 반영합니다.
- 수집 시작일을 바꾸려면 **Run workflow** 의 `start` 입력값(YYYYMMDD)을 바꾸면 됩니다.
- GitHub 는 저장소에 60일 동안 활동이 없으면 예약 실행을 자동으로 끕니다.
  꺼졌다면 Actions 탭에서 워크플로를 다시 **Enable** 하면 됩니다.
- FunETF 가 GitHub 서버의 접속을 막으면 수집이 실패합니다. 이 경우 Actions 실행 기록에
  `FunETF 에 접속하지 못했습니다` 또는 `요청이 모두 실패했습니다` 라고 남습니다.

## 내 컴퓨터에서 웹 페이지 미리 보기

```
pip install requests beautifulsoup4
python scripts/build_data.py --start 20260101
python -m http.server 8000 -d docs
```

그다음 브라우저에서 `http://localhost:8000` 을 엽니다.
(`docs/index.html` 파일을 더블클릭해서 열면 브라우저 보안 정책 때문에 데이터를 읽지 못합니다.)

## 구성

| 경로 | 역할 |
|---|---|
| `scripts/build_data.py` | FunETF 에서 구성종목을 받아 `docs/data/` 에 JSON 으로 저장 |
| `docs/index.html`, `docs/assets/` | 웹 페이지 (외부 라이브러리 없음) |
| `docs/assets/decomp.js` | 가격효과·수량효과 계산 (`streamlit_app.py` 와 같은 식) |
| `.github/workflows/pages.yml` | 데이터 수집 + GitHub Pages 배포 |
| `streamlit_app.py` | 기존 Streamlit 앱 |

`docs/data/` 는 Actions 가 매번 새로 만들기 때문에 저장소에 커밋하지 않습니다.

## 계산 방식

시작일과 종료일에 **모두 보유한 종목**만 대상으로 합니다.

- 비중변동 = 종료일 비중 − 시작일 비중
- 가격효과 = 수량이 그대로였다고 가정했을 때, 가격 변화만으로 생긴 비중 변화
- 수량효과 = 비중변동 − 가격효과

현금·예수금·선물은 계산에서 빼며, 기간 중 새로 편입되었거나 전량 매도된 종목은 표시되지 않습니다.

## Streamlit 앱 실행

```
pip install -r requirements.txt
streamlit run streamlit_app.py
```
