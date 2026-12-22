import appState from './core.js';
import { REST_ID } from './constants.js';
import { activityIntervals } from './focus-statistics.js';

function formatLocalDate(date) {
    const year = String(date.getFullYear()).padStart(4, '0');
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${year}-${month}-${day}`;
}

function formatActivityDuration(start, end) {
    const duration = Math.floor((end - start) / 60_000);
    const hours = Math.floor(duration / 60);
    const minutes = duration % 60;
    return hours > 0 ? `${hours}小时${minutes}分钟` : `${minutes}分钟`;
}

class Charts {
    static ganttChart = null;
    static workloadHeatmap = null;
    static datePicker = null;

    static init() {
        // 等待 DOM 加载完成
        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', () => this.initializeCharts());
        } else {
            this.initializeCharts();
        }
    }

    static initializeCharts() {
        this.ganttChart = echarts.init(document.getElementById('ganttChart'));
        this.workloadHeatmap = echarts.init(document.getElementById('workloadHeatmap'));
        this.datePicker = document.getElementById('ganttDatePicker');
        
        if (this.datePicker) {
            this.datePicker.value = formatLocalDate(new Date());
        }
        
        this.updateGanttChart();
        this.updateHeatmap();
        this.setupEventListeners();
        this.setupThemeListener();
    }

    static setupThemeListener() {
        // 监听主题变化事件
        document.addEventListener('mfpt:themeChanged', () => {
            // 主题变化时刷新图表
            setTimeout(() => {
                this.refreshChartsTheme();
            }, 100); // 稍微延迟以确保CSS变量已更新
        });
    }

    static refreshChartsTheme() {
        // 重新渲染图表以应用新的主题配色
        if (this.ganttChart) {
            this.updateGanttChart();
        }
        if (this.workloadHeatmap) {
            this.updateHeatmap();
        }
    }

    static setupEventListeners() {
        // 监听窗口大小变化
        window.addEventListener('resize', () => {
            if (this.ganttChart) {
                this.ganttChart.resize();
            }
            if (this.workloadHeatmap) {
                this.workloadHeatmap.resize();
            }
        });

        // 监听日期选择
        const updateSelectedDate = () => {
            this.updateGanttChart();
            document.dispatchEvent(new CustomEvent('dateChange', {
                detail: { date: this.getSelectedDate() }
            }));
        };
        this.datePicker?.addEventListener('change', updateSelectedDate);

        // 设置热力图事件监听器
        if (this.workloadHeatmap) {
            // 移除旧的事件监听器
            this.workloadHeatmap.off('mouseover');
            this.workloadHeatmap.off('mouseout');
            
            // 添加新的事件监听器
            this.workloadHeatmap.on('mouseover', (params) => {
                if (params.componentType === 'series') {
                    this.datePicker.value = params.data[0];
                    updateSelectedDate();
                }
            });

            this.workloadHeatmap.on('mouseout', () => {
                this.datePicker.value = formatLocalDate(new Date());
                updateSelectedDate();
            });
        }
    }

    static getSelectedDate() {
        const localDate = new Date();
        const picked = this.datePicker?.valueAsDate;
        if (picked) {
            localDate.setFullYear(picked.getUTCFullYear(), picked.getUTCMonth(), picked.getUTCDate());
        }
        return localDate;
    }

    static updateGanttChart() {
        if (!this.ganttChart) return;

        const selectedDate = this.getSelectedDate();
        const startOfDay = new Date(selectedDate);
        startOfDay.setHours(0, 0, 0, 0);
        const endOfDay = new Date(startOfDay);
        endOfDay.setDate(endOfDay.getDate() + 1);
        endOfDay.setHours(0, 0, 0, 0);

        const dayTasks = [];
        for (const interval of activityIntervals(appState.getHistory(), appState.getActiveEntry())) {
            const start = Math.max(interval.start, +startOfDay);
            const end = Math.min(interval.end, +endOfDay);
            const instant = interval.start === interval.end && interval.start >= +startOfDay && interval.start < +endOfDay;
            if (end > start || instant) dayTasks.push({ ...interval, start, end });
        }

        // 如果没有数据，显示空状态
        const emptyChart = dayTasks.length === 0;
        document.getElementById('ganttSummary').classList.toggle('sr-only', emptyChart);
        if (emptyChart) {
            this.updateGanttSummary(selectedDate, 0);
            const option = {
                graphic: [{
                    type: 'text',
                    left: 'center',
                    top: 'middle',
                    style: {
                        text: '当前日期没有任务记录',
                        fontSize: 14,
                        fill: getComputedStyle(document.documentElement).getPropertyValue('--md-sys-color-on-surface-variant').trim()
                    }
                }],
                xAxis: { show: false },
                yAxis: { show: false },
                grid: { show: false }
            };
            this.ganttChart.setOption(option, true);
            return;
        }

        const taskList = Array.from(new Set(dayTasks.map(task => task.taskName)));
        const timeMargin = 1000;
        let first = dayTasks[0].start;
        let last = dayTasks[0].end;
        for (const task of dayTasks) {
            first = Math.min(first, task.start);
            last = Math.max(last, task.end);
        }
        const timeRange = { start: new Date(first - timeMargin), end: new Date(last + timeMargin) };

        // 构建系列数据
        const series = [];
        for (const task of dayTasks) {
            this.addSeriesItem(series, task, task.start, task.end, taskList);
        }
        this.updateGanttSummary(selectedDate, series.length);

        // 动态计算甘特图高度
        const isMobile = window.innerWidth <= 768;
        const itemHeight = 40;
        const minHeight = 360;
        const titleHeight = 40;
        const calculatedHeight = Math.max(minHeight, taskList.length * itemHeight + titleHeight);
        
        // 更新甘特图容器高度
        document.getElementById('ganttChart').style.height = `${calculatedHeight}px`;
        this.ganttChart.resize();

        // 更新图表配置
        const option = {
            animation: false,
            tooltip: {
                formatter: function (params) {
                    const startTime = new Date(params.value[1]).toLocaleTimeString();
                    const endTime = new Date(params.value[2]).toLocaleTimeString();
                    const durationText = formatActivityDuration(params.value[1], params.value[2]);
                    return `${params.value[3]}<br/>
                            开始：${startTime}<br/>
                            结束：${endTime}<br/>
                            持续：${durationText}`;
                }
            },
            dataZoom: [{
                type: 'slider',
                xAxisIndex: 0,
                startValue: timeRange.start.getTime(),
                endValue: timeRange.end.getTime(),
                height: isMobile ? 20 : 30,
                borderColor: getComputedStyle(document.documentElement).getPropertyValue('--md-sys-color-outline').trim(),
                selectedDataBackground: {
                    lineStyle: {
                        color: getComputedStyle(document.documentElement).getPropertyValue('--md-sys-color-primary').trim()
                    },
                    areaStyle: {
                        color: getComputedStyle(document.documentElement).getPropertyValue('--md-sys-color-primary-container').trim()
                    }
                },
                fillerColor: getComputedStyle(document.documentElement).getPropertyValue('--md-sys-color-surface-variant').trim(),
                handleSize: isMobile ? 15 : 20,
                handleStyle: {
                    color: getComputedStyle(document.documentElement).getPropertyValue('--md-sys-color-primary').trim()
                },
                textStyle: {
                    color: getComputedStyle(document.documentElement).getPropertyValue('--md-sys-color-on-surface-variant').trim(),
                    fontSize: isMobile ? 10 : 12
                },
                showDetail: !isMobile,
                rangeMode: ['value', 'value']
            }, {
                type: 'inside',
                xAxisIndex: 0,
                startValue: timeRange.start.getTime(),
                endValue: timeRange.end.getTime()
            }],
            grid: {
                top: isMobile ? 40 : 60,
                bottom: isMobile ? 30 : 40,
                left: isMobile ? 60 : 80,
                right: isMobile ? 10 : 20,
                containLabel: true
            },
            xAxis: {
                type: 'time',
                position: 'top',
                min: timeRange.start.getTime(),
                max: timeRange.end.getTime(),
                axisLine: {
                    lineStyle: {
                        color: getComputedStyle(document.documentElement).getPropertyValue('--md-sys-color-outline-variant').trim()
                    }
                },
                axisLabel: {
                    color: getComputedStyle(document.documentElement).getPropertyValue('--md-sys-color-on-surface-variant').trim(),
                    fontSize: isMobile ? 10 : 12,
                    formatter: function (value) {
                        const date = new Date(value);
                        return isMobile
                            ? `${date.getHours()}:${String(date.getMinutes()).padStart(2, '0')}`
                            : date.toLocaleTimeString();
                    }
                },
                splitLine: {
                    show: !isMobile,
                    lineStyle: {
                        color: getComputedStyle(document.documentElement).getPropertyValue('--md-sys-color-outline-variant').trim(),
                        opacity: 0.3
                    }
                }
            },
            yAxis: {
                data: taskList,
                axisLine: {
                    lineStyle: {
                        color: getComputedStyle(document.documentElement).getPropertyValue('--md-sys-color-outline-variant').trim()
                    }
                },
                axisLabel: {
                    color: getComputedStyle(document.documentElement).getPropertyValue('--md-sys-color-on-surface-variant').trim(),
                    fontSize: isMobile ? 10 : 12,
                    width: isMobile ? 50 : 80,
                    overflow: 'truncate'
                }
            },
            series: [{
                type: 'custom',
                renderItem: function (params, api) {
                    const categoryIndex = api.value(0);
                    const start = api.coord([api.value(1), categoryIndex]);
                    const end = api.coord([api.value(2), categoryIndex]);
                    const height = Math.min(api.size([0, 1])[1] * 0.6, 30);
                    
                    return {
                        type: 'rect',
                        shape: {
                            x: start[0],
                            y: start[1] - height / 2,
                            width: Math.max(end[0] - start[0], 2),
                            height: height
                        },
                        style: api.style()
                    };
                },
                encode: {
                    x: [1, 2],
                    y: 0
                },
                data: series
            }]
        };

        this.ganttChart.setOption(option, true);
    }

    static updateGanttSummary(date, activityCount) {
        const label = formatLocalDate(date);
        document.getElementById('ganttSummary').textContent = activityCount
            ? `${label} 共有 ${activityCount} 段活动记录。`
            : `${label} 暂无活动记录。`;
    }

    static addSeriesItem(series, task, startTime, endTime, taskList) {
        const taskIndex = taskList.indexOf(task.taskName);
        if (taskIndex !== -1) {
            series.push({
                name: task.taskName,
                value: [
                    taskIndex,
                    new Date(startTime),
                    new Date(endTime),
                    task.taskId === REST_ID ? '休息' : task.taskName
                ],
                itemStyle: task.taskId === REST_ID ? {
                    color: getComputedStyle(document.documentElement).getPropertyValue('--md-sys-color-secondary').trim()
                } : {
                    color: getComputedStyle(document.documentElement).getPropertyValue('--md-sys-color-primary').trim()
                }
            });
        }
    }

    static updateHeatmap() {
        if (!this.workloadHeatmap) return;

        const today = new Date();
        today.setHours(12, 0, 0, 0);
        const yearAgo = new Date(today);
        yearAgo.setFullYear(today.getFullYear() - 1);

        // 初始化日期数据
        const dateData = new Map();
        for (let d = new Date(yearAgo); d <= today; d.setDate(d.getDate() + 1)) {
            dateData.set(formatLocalDate(d), 0);
        }

        // 计时跨天时，每天只统计当天的时长。
        const rangeStart = new Date(yearAgo);
        rangeStart.setHours(0, 0, 0, 0);
        const rangeEnd = new Date(today);
        rangeEnd.setDate(rangeEnd.getDate() + 1);
        rangeEnd.setHours(0, 0, 0, 0);
        for (const { taskId, start, end } of activityIntervals(appState.getHistory(), appState.getActiveEntry())) {
            if (taskId === REST_ID) continue;
            let cursor = Math.max(start, +rangeStart);
            const limit = Math.min(end, +rangeEnd);
            while (cursor < limit) {
                const nextDay = new Date(cursor);
                const date = formatLocalDate(nextDay);
                nextDay.setDate(nextDay.getDate() + 1);
                nextDay.setHours(0, 0, 0, 0);
                const next = Math.min(+nextDay, limit);
                dateData.set(date, (dateData.get(date) ?? 0) + (next - cursor) / 60_000);
                cursor = next;
            }
        }

        // 转换为ECharts数据格式
        const heatmapData = Array.from(dateData).map(([date, value]) => {
            return [date, Math.round(value)];
        });

        const dateRange = [formatLocalDate(yearAgo), formatLocalDate(today)];
        document.getElementById('heatmapSummary').textContent = `${dateRange[0]} 至 ${dateRange[1]} 的每日工时，按分钟取整。`;
        const option = this.createHeatmapOption(heatmapData, dateRange);
        this.workloadHeatmap.setOption(option, true);
    }

    static createHeatmapOption(heatmapData, dateRange) {
        // 计算布局参数
        const container = document.getElementById('workloadHeatmap');
        
        // 计算可用空间
        const weeks = 53; // 一年大约53周
        const days = 7;  // 一周7天
        const padding = {
            top: 30,    // 给月份标签留空间
            bottom: 80, // 给底部颜色条留空间
            left: 40,   // 给星期几标签留空间
            right: 40   // 让右侧边距和左侧一致，更协调
        };
        
        // 计算理想的单元格大小
        const containerWidth = container.clientWidth;
        const containerHeight = container.clientHeight;
        
        // 计算水平和垂直方向可用的空间
        const availableWidth = containerWidth - padding.left - padding.right;
        const availableHeight = containerHeight - padding.top - padding.bottom;
        
        // 分别计算基于宽度和高度的单元格大小
        const cellSizeByWidth = Math.floor(availableWidth / weeks);
        const cellSizeByHeight = Math.floor(availableHeight / days);
        
        // 选择较小的那个值作为单元格大小，确保是正方形
        const cellSize = Math.min(cellSizeByWidth, cellSizeByHeight);
        
        // 计算实际需要的总宽度
        const totalWidth = cellSize * weeks + padding.left + padding.right;
        
        // 计算水平居中的左侧边距
        const leftMargin = Math.max(padding.left, (containerWidth - (cellSize * weeks)) / 2);

        // 计算实际需要的容器高度
        const neededHeight = cellSize * days + padding.top + padding.bottom;
        
        // 更新容器高度
        container.style.height = `${neededHeight}px`;

        return {
            tooltip: {
                position: 'top',
                appendToBody: true, // 避免被容器裁剪
                formatter: function (params) {
                    const [date, minutes] = params.data;
                    const hours = Math.floor(minutes / 60);
                    const remainingMinutes = minutes % 60;
                    return `${date}<br/>工作时长: ${hours}小时${remainingMinutes}分钟`;
                }
            },
            visualMap: {
                min: 0,
                max: Math.max(...heatmapData.map(item => item[1])) || 1, // 防止没有数据时max为0
                calculable: true,
                orient: 'horizontal',
                left: 'center',
                bottom: 10,
                itemWidth: 16,
                itemHeight: 60,
                textStyle: {
                    fontSize: 12,
                    color: getComputedStyle(document.documentElement).getPropertyValue('--md-sys-color-on-surface-variant').trim()
                },
                inRange: {
                    color: [
                        getComputedStyle(document.documentElement).getPropertyValue('--md-sys-color-surface-variant').trim(),
                        // getComputedStyle(document.documentElement).getPropertyValue('--md-sys-color-primary-container').trim(),
                        getComputedStyle(document.documentElement).getPropertyValue('--md-sys-color-primary').trim()
                    ]
                }
            },
            calendar: {
                top: padding.top,
                bottom: padding.bottom,
                left: leftMargin,
                right: leftMargin, // 确保左右边距相等
                cellSize: [cellSize, cellSize],
                range: dateRange,
                itemStyle: {
                    borderWidth: 1,
                    borderColor: getComputedStyle(document.documentElement).getPropertyValue('--md-sys-color-outline-variant').trim()
                },
                splitLine: { show: false },
                yearLabel: { show: false },
                monthLabel: {
                    nameMap: 'cn',
                    fontSize: 12,
                    align: 'left',
                    margin: 12,
                    position: 'start',
                    color: getComputedStyle(document.documentElement).getPropertyValue('--md-sys-color-on-surface-variant').trim()
                },
                dayLabel: {
                    firstDay: 1,
                    nameMap: ['日', '一', '二', '三', '四', '五', '六'],
                    fontSize: 12,
                    margin: 8,
                    position: 'left',
                    color: getComputedStyle(document.documentElement).getPropertyValue('--md-sys-color-on-surface-variant').trim()
                }
            },
            series: {
                type: 'heatmap',
                coordinateSystem: 'calendar',
                data: heatmapData,
                label: {
                    show: false
                }
            }
        };
    }
}

export default Charts;
