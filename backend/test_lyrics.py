from .library import parse_lyrics


def test_enhanced_lrc_keeps_fragment_times_with_offset_and_repeated_lines():
    lines = parse_lyrics(
        "[offset:-50]\n[00:10.00][00:30.00]<00:10.00>沿着<00:10.40>海岸线<00:11.5> 向前<00:12.00>\n"
        "[00:15]这是一句普通歌词"
    )
    assert lines == [
        {"timeMs": 9950, "text": "沿着海岸线 向前", "words": [
            {"timeMs": 9950, "text": "沿着"}, {"timeMs": 10350, "text": "海岸线"},
            {"timeMs": 11450, "text": " 向前"},
        ]},
        {"timeMs": 14950, "text": "这是一句普通歌词"},
        {"timeMs": 29950, "text": "沿着海岸线 向前", "words": [
            {"timeMs": 29950, "text": "沿着"}, {"timeMs": 30350, "text": "海岸线"},
            {"timeMs": 31450, "text": " 向前"},
        ]},
    ]


def test_invalid_or_missing_word_time_does_not_manufacture_progress():
    assert parse_lyrics("[00:10]<00:12>先<00:11>后") == [{"timeMs": 10_000, "text": "先后"}]
    assert parse_lyrics("[00:10]单句<00:11>") == [{"timeMs": 10_000, "text": "单句"}]
    assert parse_lyrics("[00:10]<00:11>晚一点") == [
        {"timeMs": 10_000, "text": "晚一点", "words": [{"timeMs": 11_000, "text": "晚一点"}]},
    ]
    assert parse_lyrics("[ar:歌手]\n无时间轴") == [{"timeMs": 0, "text": "无时间轴", "timed": False}]
