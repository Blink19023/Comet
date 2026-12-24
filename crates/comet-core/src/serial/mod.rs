//! 串口会话层：对 UI 暴露打开/关闭/发送/统计与事件通道。

pub mod scheduler;
pub mod session;
pub mod types;

pub use scheduler::{LoopTaskView, LoopTimingSnapshot};
pub use session::{Session, Stats};
pub use types::{
    Chunk, SendError, SerialError, SerialEvent, SerialParams, SessionOptions, WriterMsg,
};
