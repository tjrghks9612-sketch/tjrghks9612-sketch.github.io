# Projects Download Hub

`tjrghks9612-sketch` 계정의 GitHub 프로젝트를 레포지토리 화면 없이 바로 내려받기 위한 정적 GitHub Pages 허브입니다.

- 주소: https://tjrghks9612-sketch.github.io/
- **공개 레포**: GitHub Actions가 매일 자동(및 수동 실행 시)으로 최신 릴리즈 파일 링크와 소스 ZIP 링크를 정적 HTML로 빌드해 배포합니다.
- **비공개 레포**: 페이지 우측 상단 `비공개 레포 열기 (PAT)`에서 GitHub Personal Access Token을 입력하면 브라우저가 `api.github.com`에서 파일 목록과 원본 블롭을 직접 받아 클라이언트 측에서 UTF-8 호환 `.zip`으로 즉석 패키징·다운로드합니다.
  - 권장 토큰: Fine-grained PAT (`Contents: Read-only`, `Metadata: Read-only`)
  - 토큰은 기본적으로 메모리에만 유지되며 `localStorage`에 저장하지 않습니다.
