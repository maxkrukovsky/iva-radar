# radar.py

Python 3, только стандартная библиотека. Каталог данных находит сам
(`data/plugin-data/radar`) или берёт `$RADAR_DATA`.

| Команда | Принимает | Печатает |
|---|---|---|
| `init` | - | создаёт `recipes.md` из `recipes.default.md`, если его нет |
| `commit [черновик]` | `radar.draft.json` (по умолчанию) | `radar updated: N tiles` или список ошибок схемы; код 1 при ошибке |
| `validate <файл>` | любой JSON | `ok` или ошибки |
| `url` | - | текущую ссылку на Радар |
| `status` | - | каталог, дату обновления, число плиток, ссылку |

Тесты: `python3 skills/radar/tests/test_radar.py` из корня плагина.
